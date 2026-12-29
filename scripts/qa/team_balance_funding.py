"""Offline team balance and order checks with a temporary Chrome wallet.

Use the team SDK Python and CHROME_BIN pointing to Chrome for Testing.
HTTP(S) is intercepted and the mock site never submits a transaction. Even
a missing interception cannot reach the team's loopback service or the WAN.
"""
import json
import os
from pathlib import Path
import re
import secrets
import sys
import tempfile
import traceback
from urllib.parse import parse_qs, quote, unquote, urlencode, urlsplit

from playwright.sync_api import expect, sync_playwright
from xchain import Transaction, TxOutput, address_script, p2pqh
from xchain.protocol import Record

from merged_browser import (
    COMMUNITY, DENIED_SITE, DIST, EXT, EXT_ID, REMOTE, SITE, STATUS,
    Offline, button, check_manifest, create,
)
from registration_popup import answer, request

sys.path.insert(0, str(DIST.parents[1] / 'wallet/upstream/backend'))
from server.spending import funding_sources, PROTOCOL_FEE

ORDER = dict(amount=300_000, termsHash='5b' * 32)
SECOND = dict(amount=300_000, termsHash='6b' * 32)
DID = 'ed' * 32
ORDINARY = ('aa' * 32, 0)
INCOME = ('bb' * 32, 1)
HELD = ('cc' * 32, 0)


class Team(Offline):
    def __init__(self):
        super().__init__(secrets.token_hex(24))
        self.registration = 'registered'
        self.history = []
        self.outputs = None
        self.changed_tip = False

    def funds(self, ordinary, income, point=ORDINARY):
        self.outputs = {
            key: TxOutput(amount, address_script(owner))
            for key, amount, owner in (
                (point, ordinary, self.ordinary), (INCOME, income, self.protocol)
            ) if amount
        }

    def respond(self, route):
        req = route.request
        local = req.url.startswith(COMMUNITY + 'wallet/')
        if self.outputs is None:
            return super().respond(route)
        if not local and not req.url.startswith(REMOTE + 'wallet/'):
            # Only the fixture page, status and an empty identity check are
            # allowed by the shared handler. No preflight or broadcast.
            return super().respond(route)
        payload = unquote(req.url) + json.dumps(req.all_headers())
        assert req.method == 'GET' and not req.post_data and self.password not in payload
        assert not {'cookie', 'authorization'}.intersection(req.all_headers())
        assert req.headers.get('x-web3ai-wallet') == ('2.2' if local else None)
        url = urlsplit(req.url)
        assert unquote(url.path.split('/')[-1]) == self.ordinary
        if local:
            assert parse_qs(url.query, strict_parsing=True) == {'account':[self.protocol], 'daily':[self.daily]}
        else:
            assert not url.query and all(item not in payload for item in (self.protocol, self.daily))
        response = self.snapshot(local)
        self.events.append('community' if local else 'remote')
        route.fulfill(json=response)

    def snapshot(self, local):
        coins = [dict(txid=tid, vout=index, script=out.script.hex(), amount=out.amount)
                 for (tid, index), out in self.outputs.items()
                 if local or out.script == address_script(self.ordinary)]
        response = dict(**STATUS, address=self.ordinary, available=sum(c['amount'] for c in coins),
                        utxos=coins, pending=50_000_000, immature=60_000_000, history=self.history)
        if local:
            # Deliberately large unavailable amounts never fund an order.
            held = dict(txid=HELD[0], vout=HELD[1], amount=30_000_000,
                        script=address_script(self.protocol).hex())
            response.update(account=self.protocol, locked=40_000_000, reserved=[held])
            if self.changed_tip:
                response['tip'] = 'cd' * 32
        return response

    def feed_worker(self):
        # BrowserContext.route does not intercept extension service-worker
        # fetches in this Chrome. Supply the same fixture to that worker and
        # allow one exact read only. No request is ever sent to the network.
        self.worker.evaluate('''({url,data}) => {
            self.mockReads = 0
            self.fetch = async (input, init) => {
                const headers = new Headers(init.headers)
                if (++self.mockReads !== 1 || input !== url || init.method !== 'GET' ||
                    init.credentials !== 'omit' || init.redirect !== 'error' || init.body ||
                    headers.get('X-Web3AI-Wallet') !== '2.2' || [...headers.keys()].length !== 1) {
                    self.mockRejected = true
                    throw Error('Unexpected offline worker request')
                }
                return Response.json(data)
            }
        }''', dict(url=COMMUNITY + 'wallet/' + quote(self.ordinary, safe='') + '?' +
                   urlencode(dict(account=self.protocol,daily=self.daily)), data=self.snapshot(True)))


def send(site, action, params, error=None):
    """Requests that cannot succeed with an approval dialog."""
    req = dict(v=1, id=secrets.token_hex(16), network='xctest2', action=action, params=params)
    site.evaluate("""([id, req]) => { window.reply = chrome.runtime.sendMessage(id, req) }""", [EXT_ID, req])
    try:
        return answer(site, req['id'], error)
    except AssertionError:
        code=site.evaluate('window.reply.then(v => v?.error?.code)')
        print('Unexpected',action,code if code in ('BALANCE','INVALID','BUSY','DENIED','UNAVAILABLE','NETWORK','MISMATCH','REPLAY','WAITING') else 'other',flush=True)
        raise


def balance(site, net, amount):
    net.feed_worker()
    result = send(site, 'walletBalance', {})
    assert net.worker.evaluate('self.mockReads === 1 && !self.mockRejected')
    assert result == dict(address=net.protocol, did=DID, network='xctest2', available=amount,
                          height=STATUS['height'], tip=STATUS['tip'])
    assert net.ordinary not in json.dumps(result)
    net.clean()


def grant(ctx, site, net):
    uid, popup = request(ctx, site, {})
    expect(popup.locator('#origin')).to_have_text(SITE)
    expect(popup.locator('#rows')).to_contain_text(net.protocol)
    expect(popup.locator('#notice')).to_contain_text('合并可用余额')
    expect(popup.locator('#approve')).to_have_text('允许连接')
    popup.locator('#password').fill(net.password)
    popup.locator('#approve').click()
    identity = answer(site, uid)
    assert site.evaluate('window.reply.then(reply => reply.walletOrderFunding)') is True
    assert identity['did'] == DID and identity['status'] == 'active'
    assert identity['address'] == net.protocol and net.ordinary not in json.dumps(identity)
    send(site, 'walletBalance', {}, 'DENIED')
    uid, popup = request(ctx, site, dict(purpose='session', digest=secrets.token_hex(32)), 'signMessage')
    expect(popup.locator('#notice')).to_contain_text('1 小时')
    proof = approve(site, net, uid, popup)
    assert proof['publicKey'] == identity['publicKey'] and proof['signature']
    net.daily_pub = bytes.fromhex(identity['publicKey'])
    net.clean()


def preview(ctx, site, net, order, source, prior=None):
    uid, popup = request(ctx, site, order, 'fundOrder')
    expect(popup.locator('#title')).to_have_text('签署备款交易')
    expect(popup.locator('#origin')).to_have_text(SITE)
    expect(popup.locator('#approve')).to_have_text('确认备款')
    expect(popup.locator('#notice')).to_contain_text('单独')
    expect(popup.locator('#form')).to_be_visible()
    assert not popup.locator('#password').input_value()
    rows = popup.locator('#rows')
    fields = dict(zip(rows.locator('dt').all_text_contents(), rows.locator('dd').all_text_contents(),
                      strict=True))
    assert fields['使用资金'] == source and fields['订单摘要'] == order['termsHash']
    assert fields['备款至本人的协议账户'] == net.protocol
    assert fields['商品金额'] == '0.002 测试币'
    assert fields['锁款费'] == fields['结算费'] == '0.0005 测试币'
    assert fields['备款金额（含锁款和结算费用）'] == '0.003 测试币'
    assert fields['本次备款手续费'] == '0.0005 测试币'
    assert fields['本单合计占用'] == '0.0035 测试币'
    assert fields.get('仅重送原备款交易') == prior
    assert not site.evaluate('window.responded')
    net.clean()
    return uid, popup


def approve(site, net, uid, popup, error=None):
    popup.locator('#password').fill(net.password)
    popup.locator('#approve').click()
    return answer(site, uid, error)


def verify(net, order, result, points):
    assert set(result) == {'raw', 'txid'}
    tx = Transaction.parse(bytes.fromhex(result['raw']))
    assert tx.txid == result['txid'] and tx.serialize().hex() == result['raw']
    assert [(i.txid, i.vout) for i in tx.inputs] == points
    previous = [net.outputs[point] for point in points]
    amount, terms = order['amount'], bytes.fromhex(order['termsHash'])
    account = address_script(net.protocol)
    assert tx.fee(previous) == PROTOCOL_FEE == 50_000
    delta = sum(coin.amount for coin in previous) - amount - PROTOCOL_FEE
    outputs = [TxOutput(amount, account)]
    if delta:
        outputs.append(TxOutput(delta, previous[-1].script))
    outputs.append(TxOutput(0, Record.data_hash(terms).script))
    assert tx.outputs == tuple(outputs)
    proofs = funding_sources(tx, account, address_script(net.ordinary), p2pqh(net.daily_pub), terms)
    assert all(proof.verifies(tx, i, previous[i]) for i, proof in enumerate(proofs))


def exercise(ctx, net):
    home = ctx.new_page()
    create(home, net)
    expect(home.locator('.amount strong')).to_have_text('1.23')
    home.goto(EXT + 'protocol.html')
    site = ctx.new_page()
    site.goto(DENIED_SITE + '/')
    assert site.title() == 'Offline fixture'
    for action, params in [('walletBalance', {}), ('fundOrder', ORDER)]:
        denied = site.evaluate("""async ([id, req]) => {
            try { return await chrome.runtime.sendMessage(id, req) }
            catch { return null }
        }""", [EXT_ID, dict(v=1, id=secrets.token_hex(16), network='xctest2', action=action, params=params)])
        assert denied is None or (not denied['ok'] and denied['error']['code'] == 'ORIGIN')
    site.goto(SITE + '/')
    send(site, 'walletBalance', {}, 'DENIED')
    send(site, 'fundOrder', ORDER, 'DENIED')
    assert 'community' not in net.events
    grant(ctx, site, net)
    send(site, 'walletBalance', {'address':net.ordinary}, 'INVALID')
    for patch in (dict(to=net.ordinary), dict(raw='01'), dict(amount=0), dict(termsHash='00'*32)):
        send(site, 'fundOrder', {**ORDER, **patch}, 'INVALID')
    print('PASS wrong origin, missing grant and caller-controlled fields rejected', flush=True)

    net.funds(123_000_000, 77_000_000)
    balance(site, net, 200_000_000)
    net.funds(0, 0)
    balance(site, net, 0)
    send(site, 'fundOrder', ORDER, 'BALANCE')
    net.funds(349_999, 0)
    send(site, 'fundOrder', ORDER, 'BALANCE')
    net.funds(350_001, 0)
    send(site, 'fundOrder', ORDER, 'BALANCE')
    print('PASS combined spendable only, zero funds, fee shortfall and dust refusal', flush=True)

    net.funds(10_000_000_000, 0)
    balance(site, net, 10_000_000_000)
    net.changed_tip = True
    uid, popup = request(ctx, site, ORDER, 'fundOrder')
    expect(popup.locator('#retry')).to_be_visible()
    expect(popup.locator('#approve')).to_be_hidden()
    assert not site.evaluate('window.responded')
    net.changed_tip = False
    popup.locator('#retry').click()
    expect(popup.locator('#approve')).to_have_text('确认备款')
    popup.locator('#reject').click()
    answer(site, uid, 'DENIED')
    uid, popup = preview(ctx, site, net, ORDER, '普通收款')
    net.funds(10_000_000_000, 0, ('da' * 32, 0))
    approve(site, net, uid, popup, 'MISMATCH')
    net.funds(10_000_000_000, 0)
    balance(site, net, 10_000_000_000)
    print('PASS stale tip, canceled approval and input replacement leave funds available', flush=True)

    signed = approve(site, net, *preview(ctx, site, net, ORDER, '普通收款'))
    verify(net, ORDER, signed, [ORDINARY])
    balance(site, net, 0)
    send(site, 'fundOrder', SECOND, 'BALANCE')
    print('PASS 100 faucet coins, ordinary-only funding, change and exact fee verified by SDK', flush=True)

    home.goto(EXT + 'index.html')
    home.locator('input[name=pass]').fill(net.password)
    button(home, '解锁').click()
    expect(home.locator('#wallet-route')).to_have_value('remote',timeout=25000)
    expect(home.locator('.amount strong')).to_have_text('0')
    expect(button(home, '转账')).to_be_disabled()
    assert net.events[-1] == 'remote'
    home.goto(EXT + 'protocol.html')
    assert approve(site, net, *preview(ctx, site, net, ORDER, '普通收款', signed['txid'])) == signed
    net.history = [dict(txid=signed['txid'], delta=-350_000, fee=50_000, height=STATUS['height'],
                        confirmations=1, state='confirmed', time=1, kind='funding', principal=300_000)]
    net.funds(200_000, 160_000, ('da'*32, 0))
    balance(site, net, 360_000)
    send(site, 'fundOrder', ORDER, 'REPLAY')
    print('PASS pending hold in remote view, identical retry, replay denied after confirmation', flush=True)

    combined = approve(site, net, *preview(ctx, site, net, SECOND, '普通收款和协议账户'))
    verify(net, SECOND, combined, [('da'*32, 0), INCOME])
    balance(site, net, 0)
    home.reload()
    revoke = home.locator('[data-revoke]')
    expect(revoke).to_have_attribute('data-revoke', SITE)
    revoke.click()
    expect(revoke).to_have_count(0)
    send(site, 'walletBalance', {}, 'DENIED')
    send(site, 'fundOrder', ORDER, 'DENIED')
    assert net.worker.evaluate('self.mockReads === 1 && !self.mockRejected')
    net.clean()
    print('PASS mixed inputs signed and verified, revoked site denied, no broadcast', flush=True)


def main():
    if not __debug__:
        raise RuntimeError('Assertions required')
    check_manifest()
    chrome = Path(os.environ['CHROME_BIN'])
    assert chrome.is_file() and chrome.is_absolute() and chrome.name == 'Google Chrome for Testing'
    with tempfile.TemporaryDirectory(prefix='team-order-offline-') as tmp, sync_playwright() as pw:
        ctx = pw.chromium.launch_persistent_context(
            str(Path(tmp) / 'chrome'), executable_path=str(chrome), headless=True,
            viewport={'width': 390, 'height': 600}, accept_downloads=False,
            args=['--disable-extensions-except=' + str(DIST), '--load-extension=' + str(DIST),
                  '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=http://127.0.0.1:1',
                  '--proxy-bypass-list=<-loopback>', '--disable-background-networking',
                  '--disable-sync', '--disable-component-update', '--no-first-run', '--disable-quic'])
        net = Team()
        try:
            ctx.route(re.compile(r'^https?://'), net.intercept)
            ctx.set_default_timeout(20000)
            worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
            assert worker.url == EXT + 'protocol-unified-2.2.7.js'
            net.worker = worker
            exercise(ctx, net)
        except Exception:
            print('Last intercepted actions',net.events[-7:],flush=True)
            raise
        finally:
            ctx.close()
            net.clean()


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        frames = [f for f in traceback.extract_tb(exc.__traceback__) if f.filename == __file__]
        print('FAIL', type(exc).__name__, [(f.name, f.lineno) for f in frames], flush=True)
        sys.exit(1)
