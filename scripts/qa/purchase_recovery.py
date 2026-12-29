"""Disposable Chrome wallets, real SDK-verified lock signature, fully intercepted HTTP.

No broadcast. Use CHROME_BIN, the team SDK Python, cryptography and Playwright.
A new browser profile receives just the original wallet backup and purchase files.
"""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import secrets
import sys
import tempfile
import traceback
from urllib.parse import unquote

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from playwright.sync_api import expect, sync_playwright
from xchain import Transaction, TxOutput, sha256
from xchain.protocol import Account, Coin, Payment

from merged_browser import COMMUNITY, DIST, EXT, EXT_ID, REMOTE, SITE, STATUS, button, create
from team_balance_funding import DID, Team, send
from registration_popup import answer, request as popup_request
from server.protocol import Request

API = 'http://127.0.0.1:24972/v1/'
H = STATUS['height'] + 1
TIP = H + 40
DIST = Path(os.environ.get('WALLET_QA_DIST', DIST))


class Purchase(Team):
    offline = importing = False
    claim = None
    forbidden = ()
    checked = None

    def respond(self, route):
        rq = route.request
        if not self.offline and re.fullmatch(re.escape(SITE) + r'/src/[a-z0-9-]+[.]js',rq.url):
            assert rq.method == 'GET' and rq.resource_type == 'script'
            source = Path(__file__).resolve().parents[2] / 'market/community/src' / rq.url.rsplit('/',1)[1]
            return route.fulfill(content_type='text/javascript', body=source.read_text())
        data = unquote(rq.url) + json.dumps(rq.all_headers()) + (rq.post_data or '')
        assert not {'cookie', 'authorization'}.intersection(rq.all_headers())
        assert all(s not in data for s in (*self.forbidden, self.password, 'ciphertext', 'recovery'))
        if self.offline:
            if rq.url == API + 'protocol/check':
                assert rq.method == 'POST' and rq.post_data_json['action'] == 'signRefund'
                req = Request(rq.post_data_json,False)
                assert req.tx.inputs[0].txid == self.txid and req.tx.outputs[0].amount == self.params['payment']['amount']
                self.events.append('review')
                return route.fulfill(json=dict(height=TIP, tip=STATUS['tip'], digest=req.digest.hex()))
            assert rq.method == 'GET' and not rq.post_data and 'referer' not in rq.headers
            # The backup view polls the original wallet route as soon as import completes.
            # Simulate an outage for that read too. The purchase page cannot use either service.
            if self.importing and rq.url.startswith((COMMUNITY + 'wallet/', REMOTE + 'wallet/')):
                assert unquote(rq.url.split('?')[0].split('/')[-1]) == self.ordinary
                return route.abort('connectionrefused')
            if rq.url == API + 'status':
                self.events.append('node')
                return route.fulfill(json=dict(STATUS, height=TIP))
            assert rq.url == API + 'claim/' + self.txid
            self.events.append('claim')
            if self.claim is None:
                return route.fulfill(status=404, json={'code':'UNAVAILABLE'})
            return route.fulfill(json=self.claim)
        if rq.url == COMMUNITY + 'protocol/check' and rq.post_data_json['action'] == 'signLock':
            assert rq.method == 'POST' and rq.post_data_json['params'] == self.params
            self.events.append('lock')
            self.checked = Request(rq.post_data_json, False)
            return route.fulfill(json=dict(height=STATUS['height'], tip=STATUS['tip'],
                                           digest=self.checked.digest.hex()))
        return super().respond(route)


@contextmanager
def profile(pw, net):
    with tempfile.TemporaryDirectory(prefix='purchase-offline-') as tmp:
        ctx = pw.chromium.launch_persistent_context(
            tmp, executable_path=os.environ['CHROME_BIN'], headless=True, accept_downloads=True,
            args=['--disable-extensions-except='+str(DIST),'--load-extension='+str(DIST),
                  '--host-resolver-rules=MAP * ~NOTFOUND','--proxy-server=http://127.0.0.1:1',
                  '--proxy-bypass-list=<-loopback>','--disable-background-networking',
                  '--disable-sync','--disable-component-update','--no-first-run','--disable-quic'])
        try:
            ctx.route(re.compile(r'^https?://'), net.intercept)
            ctx.set_default_timeout(90000)
            expect.set_options(timeout=60000)
            if not ctx.service_workers:
                ctx.wait_for_event('serviceworker')
            yield ctx
        finally:
            ctx.close()
            net.clean()


def build(net, keys):
    amount, fee = 123456, 50000
    buyer = Account(tuple(map(bytes.fromhex, keys['account']['keys'])), keys['account']['delay'])
    seller = Account(tuple(secrets.token_bytes(32) for _ in range(3)), 720)
    principal = TxOutput(amount, seller.lock)
    refund = sha256(bytes.fromhex(keys['refundPublicKey']))
    claimant, terms = secrets.token_bytes(32), secrets.token_hex(32)
    secret, factor, iv = secrets.token_bytes(32), secrets.token_bytes(32), secrets.token_bytes(12)
    coin = Coin(secrets.token_hex(32), 0, TxOutput(amount + 2*fee, buyer.lock))
    pay = Payment(H, claimant, refund, buyer.lock, sha256(secret), (principal,), fee)
    tx = Transaction((coin.input(),), (pay.output, TxOutput(0,pay.record.script)), locktime=H-1, expiry=H)
    payment = dict(block=H, claimant=claimant.hex(), refundKey=refund.hex(), amount=amount,
                   refundAccount=keys['account'], sellerAccount=dict(keys=[k.hex() for k in seller.keys],
                   delay=seller.delay), fee=fee, secretHash=sha256(secret).hex(), wait=6, margin=36)
    net.params = dict(raw=tx.serialize().hex(), prevout=dict(amount=coin.value, script=buyer.lock.hex()),
                      termsHash=terms, payment=payment)
    net.plain = ('Offline purchase ' + secrets.token_hex(28)).encode()
    fp = 'sha256:' + sha256(net.plain).hex()
    context = json.dumps(['ds-delivery-rc2', 'aa'*16, 'bb'*32, DID, 'cc'*32, str(amount), fp,
                          'use', 'bundle', str(fee), str(fee), '0', str(amount), 'hkdf-zk-v1'],
                         separators=(',', ':'))
    key = HKDF(algorithm=SHA256(), length=32, salt=secret, info=context.encode()).derive(factor)
    net.cipher = AESGCM(key).encrypt(iv, net.plain, fp.encode())
    net.secret = secret.hex()
    net.recovery = dict(context=context, termsHash=terms, factor=factor.hex(), iv=iv.hex(),
                        secretHash=sha256(secret).hex(), keyHash=sha256(key).hex(),
                        digest=sha256(net.cipher).hex(), ext='txt', size=len(net.cipher))
    net.forbidden = (key.hex(), secret.hex(), factor.hex(), fp, net.plain.decode(), iv.hex(),
                     net.recovery['digest'], net.recovery['keyHash'], net.cipher.hex())


def sign(ctx, home, net):
    site = ctx.new_page()
    site.goto(SITE + '/')
    assert send(site, 'purchaseSupport', {}) == {'purchase':1}
    for action, params in [('connect', {}), ('signMessage', dict(purpose='session', digest=secrets.token_hex(32)))]:
        uid, popup = popup_request(ctx, site, params, action)
        expect(popup.locator('#origin')).to_have_text(SITE)
        popup.locator('#password').fill(net.password)
        popup.locator('#approve').click()
        site.wait_for_function('window.responded', polling=200)
        result = answer(site, uid)
        if action == 'connect':
            assert result['did'] == DID and result['address'] == net.protocol
        else:
            assert result['signature'] and result['publicKey'] == net.wallet['protocol']['keys']['publicKey']
    print('PASS fixture-only connection and login')
    build(net, net.wallet['protocol']['keys'])

    def request(**patch):
        uid = secrets.token_hex(16)
        data = dict(v=1, id=uid, action='signLock', network='xctest2', params=net.params,
                    recovery=dict(net.recovery, **patch))
        site.evaluate('''([id,data]) => {
            window.responded = false
            window.reply = chrome.runtime.sendMessage(id,data).then(value => {
                window.responded = true
                return value
            })
        }''', [EXT_ID, data])
        return uid

    for invalid in (dict(secretHash='fe'*32), dict(termsHash='a1'*32), dict(size=16),
                    dict(ext='../txt'), dict(context=net.recovery['context'].replace('123456','123457'))):
        answer(site, request(**invalid), 'INVALID')
    assert not net.checked
    uid = request(context=net.recovery['context'].replace(DID, 'f1'*32))
    site.wait_for_function('window.responded', polling=200)
    answer(site, uid, 'INVALID')
    assert not net.checked
    print('PASS altered recovery fields denied')
    # A real community checkout sends its attachment only to the actual Chrome extension.
    with ctx.expect_page() as event:
        site.evaluate('''async ([params,details,bytes]) => {
          const {approve,useWallet} = await import('/src/plugin-wallet.js')
          const {withPurchase} = await import('/src/wallet-recovery.js')
          const [,id,listingId,buyer,seller,amount,fingerprint,license,mode,lockFee,settleFee,
            commission,sellerNet,proofPolicy] = JSON.parse(details.context)
          const t = {id,listingId,buyer,seller,amount,fingerprint,license,mode,lockFee,settleFee,
            commission,sellerNet,proofPolicy,status:'ordered',delivery:'key',network:'xctest2',
            termsHash:params.termsHash,digest:details.digest}
          const state = {did:buyer,trades:[t],chain:{team:true,isolated:false,plugin:true,height:3000}}
          useWallet(state)
          const packet = {iv:details.iv,digest:t.digest,cipher:Uint8Array.from(bytes)}
          window.reply = null
          window.purchase = withPurchase(state,t,{packet,details},true,async()=>{
            window.reply = await approve({id:'approval',action:'signLock',params},buyer,'lock',id)
            return new Promise(done => { window.recordReceipt = txId => done({txId,status:'pending'}) })
          })
        }''', [net.params,net.recovery,list(net.cipher)])
    popup = event.value
    expect(popup.locator('#notice')).to_contain_text('加密保存')
    popup.locator('#rights').check()
    popup.locator('#password').fill(net.password)
    popup.locator('#approve').click()
    site.wait_for_function('!!window.recordReceipt', polling=200)
    reply = site.evaluate('window.reply')
    assert set(reply) == {'id','result'} and reply['id'] == 'approval'
    signed = reply['result']
    req = net.checked
    assert set(signed) == {'publicKey','signature','digest'}
    assert signed['digest'] == req.digest.hex() and signed['publicKey'] == req.owner.hex()
    tx = req.tx.with_script(0, req.proof(bytes.fromhex(signed['signature'])))
    assert Request(dict(req.payload, raw=tx.serialize().hex()), True).signed == tx
    net.txid = tx.txid
    with site.expect_download() as event:
        site.evaluate('txid => window.recordReceipt(txid)',tx.txid)
    net.xcp = event.value.path().read_bytes()
    assert net.xcp[:4] == b'XCP1'
    end = 8 + int.from_bytes(net.xcp[4:8],'big')
    assert net.xcp[end:] == net.cipher
    sealed = json.loads(net.xcp[8:end])
    assert sealed['txid'] == tx.txid and sealed['to'] == 'xctest2/purchase/1'
    records = home.evaluate('chrome.storage.local.get(null)')
    assert records['purchase.lock.'+tx.txid] == sealed
    assert records['refund.lock.'+tx.txid]['to'] == 'xctest2/refund/1'
    assert all(s not in json.dumps([reply, records]) for s in (*net.forbidden, net.password))
    assert net.events.count('lock') == 2
    print('PASS malformed recovery fields and wrong DID denied, SDK verified lock, encrypted local receipts, no broadcast')
    net.offline = True
    return sealed


def upload(page, selector, name, data):
    page.locator(selector).set_input_files(dict(name=name, mimeType='application/octet-stream', buffer=data))


def download(page, selector):
    with page.expect_download() as event:
        page.locator(selector).click()
    return event.value.path().read_bytes()


def attempt(page, net, expected, secret='', password=None, success=False):
    if secret:
        if not page.locator('#secret').is_visible():
            page.locator('details summary').click()
        page.locator('#secret').fill(secret)
    page.locator('#password').fill(net.password if password is None else password)
    page.locator('#recover').click()
    expect(page.locator('#recover')).to_be_enabled()
    expect(page.locator('#status')).to_contain_text(expected)
    assert not page.locator('#password').input_value() and not page.locator('#secret').input_value()
    if success:
        expect(page.locator('#download')).to_be_visible()
        assert download(page,'#download') == net.plain
    else:
        expect(page.locator('#download')).to_be_hidden()
        assert not page.locator('#download').get_attribute('href')
    net.clean()


def saved(page, net, record):
    page.goto(EXT + 'recovery.html')
    page.locator('#saved').select_option(net.txid)
    net.xck = download(page, '#export')
    assert json.loads(net.xck) == record
    assert json.loads(net.xcp[8:8+int.from_bytes(net.xcp[4:8],'big')]) == json.loads(net.xck)
    print('PASS real market attachment, sanitized approval and automatic XCP match saved wallet ticket')
    start = len(net.events)
    invalid = net.cipher[:-1] + bytes([net.cipher[-1] ^ 1])
    upload(page, '#cipher', 'packet.bin', invalid)
    attempt(page, net, '密文与订单不符')
    upload(page, '#cipher', 'packet.bin', net.cipher)
    attempt(page, net, '请先恢复原钱包', password='wrong')
    attempt(page, net, '领取秘密', secret='dc'*32)
    attempt(page, net, '离线核验通过', secret=net.secret, success=True)
    assert len(net.events) == start
    attempt(page, net, '未查到领取记录')
    claim = dict(lockTxId=net.txid, secret=net.secret, txid='ef'*32, height=H+6, confirmations=TIP-H-5)
    for patch in (dict(height=H+5, confirmations=TIP-H-4), dict(height=H+37, confirmations=TIP-H-36),
                  dict(confirmations=0), dict(lockTxId='ef'*32)):
        net.claim = dict(claim, **patch)
        attempt(page, net, '未核实')
    net.claim = dict(claim, secret='db'*32)
    attempt(page, net, '领取秘密')
    net.claim = claim
    attempt(page, net, '已核实领取记录', success=True)
    print('PASS saved ticket, bad ciphertext, password and secret, offline recovery, missing, early, late and mismatched claims')


def moved(pw, net):
    net.importing = True
    with profile(pw, net) as ctx:
        home = ctx.new_page()
        home.goto(EXT + 'index.html')
        button(home, '恢复钱包').click()
        upload(home, 'input[name=file]', 'wallet.json', json.dumps(net.wallet).encode())
        home.locator('input[name=pass]').fill(net.password)
        button(home, '恢复钱包').click()
        expect(home.get_by_role('heading',name='保存通用钱包备份')).to_be_visible()
        home.reload()
        with ctx.expect_page() as event:
            button(home, '恢复购买数据').click()
        page = event.value
        page.wait_for_url(EXT+'recovery.html')
        net.importing = False
        print('PASS imported original wallet in fresh profile')
        expect(page.locator('#saved option')).to_have_count(1)
        start = len(net.events)
        upload(page, '#file', 'packet.xcp', b'XCP1'+bytes([255])*4+net.cipher)
        attempt(page, net, '请选取')
        upload(page, '#file', 'packet.xcp', net.xcp)
        attempt(page, net, '离线核验通过', secret=net.secret, success=True)
        upload(page, '#cipher', 'packet.bin', net.cipher)
        attempt(page, net, '请选取')
        other = dict(json.loads(net.xck), txid='ce'*32)
        upload(page, '#file', 'packet.xck', json.dumps(other).encode())
        attempt(page, net, '请先恢复原钱包')
        assert len(net.events) == start
        upload(page, '#file', 'packet.xck', net.xck)
        attempt(page, net, '文件指纹一致', success=True)
        # Review only, no signature and no broadcast. Test an unspent-lock response separately.
        review = ctx.new_page()
        review.goto(EXT+'refund.html')
        for name, data in [('packet.xcp',net.xcp),('ticket.xck',net.xck)]:
            upload(review, '#file', name, data)
            review.locator('#expected').fill(net.txid)
            review.locator('#readpass').fill(net.password)
            review.locator('#check').click()
            expect(review.locator('#review')).to_be_visible()
            assert not review.locator('#confirm').is_checked()
            review.locator('#cancel').click()
        assert net.events.count('review') == 2
        print('PASS imported XCK and XCP for refund preview, no automatic consent')
        page.evaluate("chrome.storage.local.set({unifiedEpoch:crypto.randomUUID()})")
        expect(page.locator('#download')).to_be_hidden()
        expect(page.locator('#status')).to_contain_text('设置已变更')
    print('PASS fresh profile wallet import, malformed or mixed bundle, modified receipt, XCP offline and XCK+BIN online, wallet change')


def main():
    assert (DIST / 'recovery.html').is_file()
    with sync_playwright() as pw:
        net = Purchase()
        with profile(pw, net) as ctx:
            home = ctx.new_page()
            create(home, net)
            expect(home.locator('.amount strong')).to_have_text('1.23')
            home.goto(EXT+'protocol.html')
            net.wallet = home.evaluate("async () => (await chrome.storage.local.get('unifiedWallet')).unifiedWallet")
            record = sign(ctx, home, net)
            saved(home, net, record)
        wrong = Purchase()
        with profile(pw, wrong) as ctx:
            home = ctx.new_page()
            create(home, wrong)
            expect(home.locator('.amount strong')).to_have_text('1.23')
            home.goto(EXT+'recovery.html')
            wrong.offline = True
            upload(home, '#file', 'packet.xcp', net.xcp)
            attempt(home, wrong, '请先恢复原钱包')
            assert 'node' not in wrong.events
        print('PASS wrong wallet rejected before lookup')
        moved(pw, net)


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('Assertions required')
    try:
        main()
    except Exception as exc:
        frames = [f for f in traceback.extract_tb(exc.__traceback__) if Path(f.filename).parent == Path(__file__).parent]
        print('FAIL', type(exc).__name__, [(Path(f.filename).name, f.name, f.lineno) for f in frames], flush=True)
        sys.exit(1)
