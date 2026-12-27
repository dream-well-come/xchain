"""Disposable Chrome profiles against the local Lite market and isolated wallet only.

Run with the 2.1.0 isolated package built, the Lite test server on port 4179
and Python Playwright installed. CHROME_BIN may point at Chrome for Testing.
Never supply a real password, Chrome profile or team service.
"""
import argparse
from contextlib import contextmanager
from decimal import Decimal
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import tempfile
import time
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[2]
SITE = 'http://127.0.0.1:4179'
SERVICE = 'http://127.0.0.1:24971'
EXTENSION = ROOT / 'wallet/dist'
TEST_ID = 'pcnmfgknapokdcdgdciikipbpceecjhh'
PREFIX = 'chrome-extension://' + TEST_ID + '/'
TIMEOUT = 45_000


def wallet_view(path):
    conn = http.client.HTTPConnection('127.0.0.1', 24971, timeout=15)
    try:
        conn.request('GET', '/v1/' + path)
        res = conn.getresponse()
        assert res.status == 200, f'Isolated wallet GET failed ({res.status})'
        return json.loads(res.read())
    finally:
        conn.close()


def isolated():
    manifest = json.loads((EXTENSION / 'manifest.json').read_bytes())
    assert manifest['version'] == '2.1.0'
    assert manifest['host_permissions'] == [SERVICE + '/*']
    assert manifest['background']['service_worker'] == 'protocol-worker.js'
    s = wallet_view('status')
    assert (s['network'] == 'xctest2' and s['lab'] is True and s['checkpoint'] is None
            and s['teamAnchor'] is None and s['height'] >= 101), 'Expected a disposable, isolated chain'


class Actor:
    def __init__(self, context, role):
        self.role = role
        self.context = context
        self.password = secrets.token_hex(24)
        self.page = context.new_page()
        self.popups = []
        self.events = []
        self.leaks = []
        self.did = self.address = None
        context.on('response', self.record)
        context.on('request', self.check_privacy)
        self.page.goto(SITE + '/')
        self.launcher = self.page.locator('[data-wallet-connect]:visible')
        self.launcher.wait_for(state='visible')
        state = self.state()
        assert state.get('did') == 'visitor'
        assert state['chain']['guest'] and state['chain']['isolated'] and state['chain']['plugin']
        assert not state['chain'].get('team')

    def verify_download(self):
        download = self.context.request.get(SITE + '/wallet-extension.zip', max_redirects=0)
        assert download.status == 200
        name = 'Web3AI-xChain-Chrome-2.1.0-isolated.zip'
        assert name in download.headers['content-disposition']
        local = (ROOT / 'wallet' / name).read_bytes()
        assert download.body() == local
        checksum = self.page.evaluate("""async () =>
            (await import('./src/wallet-release.js')).walletBuilds.isolated.sha256""")
        assert checksum == hashlib.sha256(local).hexdigest()
        print('PASS served extension, local ZIP and release SHA-256 agree', flush=True)

    def record(self, response):
        path = urlsplit(response.url).path
        if path.startswith('/api/') and response.request.method == 'POST':
            self.events.append((path, response.status))
            if path == '/api/plugin/connect' and response.status == 200:
                self.address = response.request.post_data_json['snapshot']['address']

    def balance(self):
        assert self.address and re.fullmatch('[a-zA-Z0-9:]+', self.address)
        state = wallet_view('wallet/' + self.address)
        assert state['lab'] and not state['immature'] and not state['pending']
        return state['available']

    def check_privacy(self, request):
        if not request.url.startswith(('http:', 'https:')):
            return
        parsed = urlsplit(request.url)
        if parsed.netloc not in ('127.0.0.1:24971', '127.0.0.1:4179'):
            self.leaks.append('external')
        raw = request.url.encode() + (request.post_data_buffer or b'')
        if any(needle in raw for needle in (self.password.encode(), b'privateKey', b'seedPhrase', b'private-lite.example')):
            self.leaks.append('secret')

    def button(self, label):
        return self.page.get_by_role('button', name=label, exact=True)

    @property
    def dialog(self):
        return self.page.locator('dialog[open]:visible').last

    def signed_draft(self):
        self.page.bring_to_front()
        self.button('发布数据').click()
        draft = self.page.locator('dialog[open] form[data-type=list]')
        title = '文件草稿 ' + secrets.token_hex(5)
        draft.locator('[data-source-file]').set_input_files(
            dict(name='example.txt',mimeType='text/plain',buffer=b'private-lite.example'))
        draft.locator('[data-source-hash]').wait_for()
        draft.locator('[name=title]').fill(title)
        draft.locator('[name=summary]').fill('隔离环境草稿')
        draft.locator('[name=price]').fill('0.001')
        click(draft,'确认发布')
        self.page.locator('[data-connect-now]').click()
        self.prompt('连接网页')
        self.prompt('登录身份验证')
        self.prompt('登记协议身份')
        self.page.locator('[data-plugin-panel]').wait_for(state='hidden')
        expect(draft.locator('[name=title]')).to_have_value(title)
        assert self.state()['did'] != 'visitor'
        assert not any(l['title'] == title for l in self.state()['listings'])
        click(draft,'确认发布')
        self.prompt('签署业务消息', purpose='listing')
        self.page.locator('.grid').get_by_text(title).wait_for()
        assert not self.leaks and self.balance() == 100_000_000
        print('PASS guest draft survived DID login, explicit publication and no file disclosure', flush=True)

    def reconnect(self):
        self.page.bring_to_front()
        before = self.balance()
        self.launcher.click()
        expect(self.dialog).to_contain_text(self.did)
        self.dialog.locator('[data-disconnect]').click()
        expect(self.launcher).to_have_text('连接钱包', timeout=TIMEOUT)
        guest = self.state()
        assert guest['did'] == 'visitor' and guest['chain']['guest'] and not guest['trades']
        self.start_connect()
        self.prompt('登录身份验证')
        expect(self.launcher).to_contain_text(self.did[:6], timeout=TIMEOUT)
        assert self.state()['did'] == self.did and self.balance() == before
        assert self.popups.count(('登记协议身份', False)) == 1 and not self.leaks
        print('PASS logout hides orders, returning wallet re-authenticates without duplicate registration', flush=True)

    def start_connect(self):
        self.page.bring_to_front()
        connect = self.page.locator('[data-connect-now]:visible')
        if not connect.is_visible():
            self.launcher.click()
        connect.click()

    def prompt(self, title, *, refuse=False, purpose=None, terms_hash=None):
        # Chrome may report an empty target URL at creation and navigate it
        # asynchronously. Accept only this exact extension's protocol document.
        until = time.monotonic() + TIMEOUT / 1000
        while True:
            pending = [p for p in self.context.pages if p.url.startswith(PREFIX + 'protocol.html#')]
            if pending:
                assert len(pending) == 1
                popup = pending[0]
                break
            if time.monotonic() >= until:
                raise AssertionError(f'{self.role} missing {title}, API status {self.events[-4:]}')
            self.page.wait_for_timeout(100)
        popup.locator('#approve').wait_for(state='visible')
        assert '本机隔离链' in popup.locator('#mode').inner_text()
        assert popup.locator('#origin').inner_text() == SITE
        assert popup.locator('#title').inner_text() == title, 'Unexpected approval type'
        rows = popup.locator('#rows').inner_text()
        if purpose:
            assert purpose in rows
        if title == '登录身份验证':
            assert '不支付资金' in popup.locator('#notice').inner_text()
            assert popup.locator('#approve').inner_text() == '确认登录'
        if terms_hash:
            assert terms_hash in rows, 'Order commitment missing in the wallet'
        if title == '签署备款交易':
            assert all(text in rows for text in ('0.002 测试币', '0.0005 测试币', '0.0025 测试币'))
        if title == '签署条件锁款':
            assert self.address in rows
            assert all(mark in rows for mark in ('①', '②', '③', '④'))
            assert not popup.locator('#rights').is_checked()
            assert popup.locator('#rights').is_visible()
        if refuse:
            popup.locator('#reject').click()
        else:
            if title == '连接网页':
                assert popup.locator('#repeat').is_visible(), 'Not a fresh profile'
                popup.locator('#repeat').fill(self.password)
            if title == '签署条件锁款':
                popup.locator('#rights').check()
            popup.locator('#password').fill(self.password)
            popup.locator('#approve').click()
        while not popup.is_closed():
            if time.monotonic() >= until:
                raise AssertionError(f'{self.role} {title} did not complete')
            self.page.wait_for_timeout(100)
        self.popups.append((title, refuse))
        print('PASS', self.role, 'rejected' if refuse else 'approved', title, flush=True)

    def state(self):
        return self.page.evaluate("""async () => {
            const res = await fetch('/api/community', {cache:'no-store',redirect:'error'})
            return res.ok ? await res.json() : {httpStatus:res.status}
        }""")

    def login(self, reject=False):
        if reject:
            self.start_connect()
            self.prompt('连接网页', refuse=True)
            assert self.state().get('did') == 'visitor', 'Refusal must not start a session'
            assert not any(path.startswith('/api/plugin/') for path, _ in self.events)
            self.page.reload()
        self.start_connect()
        self.prompt('连接网页')
        self.prompt('登录身份验证')
        self.prompt('登记协议身份')
        self.page.locator('[data-plugin-panel]').wait_for(state='hidden')
        self.launcher.wait_for(state='visible')
        until = time.monotonic() + TIMEOUT / 1000
        while time.monotonic() < until:
            state = self.state()
            if state.get('did') not in (None, 'visitor'):
                break
            self.page.wait_for_timeout(300)
        self.did = state.get('did')
        assert re.fullmatch('[0-9a-f]{64}', self.did or ''), 'DID not authenticated'
        assert state['chain']['isolated'] is True and not state['chain'].get('team')
        assert not state['chain']['guest'] and state['chain']['plugin']
        assert not self.leaks, self.leaks
        assert ('/api/plugin/connect', 200) in self.events
        assert self.events.count(('/api/plugin/authorize', 200)) >= 2
        self.page.reload()
        self.launcher.wait_for(state='visible')
        assert self.state()['did'] == self.did
        assert self.balance() == int(state['chain']['protocolBalance']) == 100_000_000
        expect(self.launcher).to_contain_text('1 测试币', timeout=TIMEOUT)
        print('PASS', self.role, 'DID verified, reloaded same session', flush=True)


@contextmanager
def actor(playwright, role):
    with tempfile.TemporaryDirectory(prefix='web3ai-lite-test-') as folder:
        args = ['--load-extension=' + str(EXTENSION), '--disable-extensions-except=' + str(EXTENSION),
                '--disable-background-networking', '--disable-sync', '--disable-component-update',
                '--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns',
                '--no-first-run', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
                '--proxy-server=http://127.0.0.1:1']
        chrome = os.environ.get('CHROME_BIN')
        ctx = playwright.chromium.launch_persistent_context(
            folder, args=args, headless=True, viewport={'width': 1390, 'height': 960},
            **({'executable_path': chrome} if chrome else {'channel': 'chromium'}))
        try:
            ctx.set_default_timeout(TIMEOUT)
            worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
            assert worker.url == PREFIX + 'protocol-worker.js'
            user = Actor(ctx, role)
            try:
                yield user
            except Exception:
                print(role, 'recent POSTs', user.events[-6:], flush=True)
                if not user.page.is_closed():
                    messages = user.page.locator(
                        'dialog[open] .error, .transfer-status, [data-plugin-panel] [role=status]'
                    ).all_inner_texts()
                    for msg in messages:
                        if msg and user.password not in msg and 'private-lite.example' not in msg:
                            print(role, re.sub('[a-zA-Z0-9]{24,}', '…', msg)[:150], flush=True)
                raise
        finally:
            ctx.close()


def click(parent, title):
    parent.get_by_role('button', name=title, exact=True).click()


def wallet_home(actor, expected):
    page = actor.context.new_page()
    page.goto(PREFIX + 'index.html')
    login = page.locator('form.unlock input[name=pass]')
    login.wait_for()
    assert page.url == PREFIX + 'index.html'
    login.fill(actor.password)
    click(page, '解锁')
    expect(page.locator('.amount strong')).to_have_text(expected, timeout=TIMEOUT)
    expect(page.locator('.amount span')).to_have_text('测试币')
    expect(page.locator('.breakdown b')).to_have_text(['0', '0', '0'])
    return page


def wallet_review(seller, buyer, *, transfer=False):
    receiving = wallet_home(buyer, '0.9975')
    click(receiving, '收款')
    expect(receiving.locator('.qr svg')).to_be_visible()
    destination = receiving.locator('code.address').inner_text()
    assert destination.startswith('xctesttwo:') and destination != buyer.address
    paying = wallet_home(seller, '1.001')
    click(paying, '转账')
    paying.locator('textarea').fill(destination)
    paying.locator('input[inputmode=decimal]').fill('0.0001')
    click(paying, '核对转账')
    paying.get_by_role('button', name='确认签名并发送').wait_for()
    review = paying.locator('main').inner_text()
    assert all(item in review for item in (destination, '0.0001', '手续费', '总支出', '协议账户'))
    assert paying.locator('input[name=approval]').is_visible()
    click(paying, '取消转账')
    assert seller.balance() == 100_100_000 and buyer.balance() == 99_750_000
    assert not buyer.leaks and not seller.leaks
    print('PASS wallet balances in test coins, QR receipt, transfer preview and cancellation', flush=True)

    if not transfer:
        return

    # Send only between the two ephemeral wallets on the test's isolated node.
    isolated()
    click(paying, '核对转账')
    expect(paying.locator('main .panel code')).to_have_text(destination)
    assert wallet_view('wallet/' + destination)['available'] == 0
    value = paying.locator('main .row').filter(has_text='手续费').locator('strong').inner_text()
    fee = Decimal(value) * 100_000_000
    assert fee > 0 and fee == int(fee)
    assert paying.url == PREFIX + 'index.html'
    paying.locator('input[name=approval]').fill(seller.password)
    click(paying, '确认签名并发送')
    paying.get_by_role('button', name='返回钱包').wait_for()
    txid = paying.locator('main .panel code').inner_text()
    assert re.fullmatch('[a-f0-9]{64}', txid)
    paying.get_by_text('已核对有效区块。', exact=True).wait_for()
    assert wallet_view('tx/' + txid)['state'] == 'confirmed'
    sent = wallet_view('wallet/' + seller.address)
    got = wallet_view('wallet/' + destination)
    assert sent['lab'] and got['lab'] and sent['tip'] == got['tip']
    assert got['available'] == 10_000
    assert sent['available'] == 100_100_000 - 10_000 - fee
    assert int(seller.state()['chain']['protocolBalance']) == sent['available']
    assert int(buyer.state()['chain']['protocolBalance']) == 99_750_000
    for wallet, delta in ((sent, -10_000 - fee), (got, 10_000)):
        history = [e for e in wallet['history'] if e['txid'] == txid]
        assert len(history) == 1 and history[0]['state'] == 'confirmed'
        assert history[0]['delta'] == delta and history[0]['fee'] == fee
    click(paying, '返回钱包')
    click(receiving, '返回')
    remaining = format(Decimal(sent['available']) / 100_000_000, 'f')
    expect(paying.locator('.amount strong')).to_have_text(remaining, timeout=TIMEOUT)
    expect(receiving.locator('.amount strong')).to_have_text('0.9976', timeout=TIMEOUT)
    assert not buyer.leaks and not seller.leaks
    print('PASS ordinary transfer 0.0001 test coins, fee', format(fee / 100_000_000, 'f'),
          'remaining', remaining, 'recipient total 0.9976', flush=True)


def trade(seller, buyer, *, resume=False):
    title = '插件验收 ' + secrets.token_hex(5)
    url = 'https://private-lite.example/' + secrets.token_hex(16) + '?v=4#sample'
    buyer_trade = buyer.page.locator('.trade').filter(has_text=title)
    seller_trade = seller.page.locator('.trade').filter(has_text=title)

    def order():
        state = buyer.state()
        assert 'private-lite.example' not in json.dumps(state)
        listing = next(l for l in state['listings'] if l['title'] == title)
        return next(t for t in state['trades'] if t['listingId'] == listing['id'])

    seller.button('发布数据').click()
    form = seller.dialog
    click(form, '开放链接')
    form.locator('[data-source-url]').fill(url)
    form.locator('[data-source-hash]').wait_for()
    form.locator('[name=title]').fill(title)
    form.locator('[name=summary]').fill('临时浏览器之间的隔离链交付测试')
    form.locator('[name=price]').fill('0.001')
    expect(form.locator('[name=delivery]')).to_have_value('link')
    click(form, '确认发布')
    seller.prompt('签署业务消息', purpose='listing')
    seller.page.locator('.grid').get_by_text(title).wait_for()
    buyer.button('数据广场').click()
    click(buyer.page.locator('.grid .card').filter(has_text=title), '发起交易')
    click(buyer.dialog, '创建订单')
    buyer.prompt('签署业务消息', purpose='buy')
    buyer_trade.wait_for()
    fresh = order()
    assert fresh['status'] == 'ordered' and not fresh.get('termsTxId')
    assert fresh['seller'] == seller.did and fresh['buyer'] == buyer.did
    assert fresh['fingerprint'].startswith('link-v1:')
    assert buyer.balance() == seller.balance() == 100_000_000
    print('PASS signed listing, unpaid order and separate identities', flush=True)

    click(buyer_trade, '接收链接')
    click(buyer.dialog, '开始接收')
    seller.button('我的交易').click()
    click(seller_trade, '发送链接')
    click(seller.dialog, '连接并发送')
    seller.prompt('签署业务消息', purpose='order')
    seller.dialog.get_by_role('button', name='完成', exact=True).wait_for()
    seller.page.keyboard.press('Escape')
    pay = buyer.dialog.locator('[data-pay]')
    pay.wait_for()
    assert 'private-lite.example' not in buyer.dialog.inner_text()
    signed = order()
    assert signed['status'] == 'ordered' and signed['termsHash'] and not signed.get('lockTxId')
    assert all(int(signed[field]) == 50_000 for field in ('fundingFee', 'lockFee', 'settleFee'))
    assert int(signed['amount']) == int(signed['sellerNet']) == 100_000
    assert not buyer.leaks and not seller.leaks
    print('PASS signed order, encrypted peer delivery, no plaintext URL', flush=True)

    pay.click()
    buyer.prompt('签署备款交易', terms_hash=signed['termsHash'])
    # The UI may wait here for explicit confirmation to resume the funded order.
    until = time.monotonic() + TIMEOUT / 1000
    while time.monotonic() < until:
        if any(p.url.startswith(PREFIX + 'protocol.html#') for p in buyer.context.pages):
            break
        if pay.is_visible():
            funded = order()
            assert funded['fundingPending'] and funded['termsTxId'] and not funded.get('lockTxId')
            pay.click()
            break
        buyer.page.wait_for_timeout(100)
    if resume:
        buyer.prompt('签署条件锁款', refuse=True, terms_hash=signed['termsHash'])
        click(buyer.dialog, '返回交易')
        buyer.page.reload()
        buyer.button('我的交易').click()
        funded = order()
        assert funded['fundingPending'] and funded['termsTxId'] and not funded.get('lockTxId')
        assert seller.balance() == 100_000_000
        click(buyer_trade, '继续锁款')
        pay.click()
    buyer.prompt('签署条件锁款', terms_hash=signed['termsHash'])
    buyer.dialog.get_by_text(re.compile('领取交易已确认')).wait_for()
    click(buyer.dialog, '返回交易')
    completed = order()
    assert completed['status'] == 'confirmed' and completed['settlement'] == 'claimed'
    if resume:
        assert completed['termsTxId'] == funded['termsTxId']
        assert buyer.popups.count(('签署备款交易', False)) == 1
        print('PASS refused first lock, resumed original funding after page reload', flush=True)
    assert not completed['delivered'] and completed['termsHash'] == signed['termsHash']
    ids = [completed[key] for key in ('listingId', 'termsHash', 'termsTxId', 'lockTxId', 'txId')]
    assert len(set(ids)) == len(ids) and all(re.fullmatch('[0-9a-f]{64}', text) for text in ids)
    transactions = [wallet_view('tx/' + txid) for txid in ids[-3:]]
    assert all(tx['state'] == 'confirmed' for tx in transactions)
    funding, lock, claim = (tx['height'] for tx in transactions)
    assert funding < lock == completed['lockHeight']
    assert lock + 6 == completed['firstClaim'] <= claim <= completed['lastClaim'] == lock + 36
    assert seller.balance() == 100_100_000 and buyer.balance() == 99_750_000
    assert int(seller.state()['chain']['protocolBalance']) == 100_100_000
    assert int(buyer.state()['chain']['protocolBalance']) == 99_750_000
    print('PASS funding, lock, claim, block heights and exact balances', flush=True)

    click(buyer_trade, '核验链接')
    link = buyer.dialog.locator('a[target=_blank]')
    link.wait_for()
    assert link.get_attribute('href') == url
    buyer.page.keyboard.press('Escape')
    assert not order()['delivered']
    buyer.page.reload()
    buyer.button('我的交易').click()
    click(buyer_trade, '核验链接')
    click(buyer.dialog, '确认链接可用并签收')
    buyer.dialog.get_by_text('已签收', exact=True).wait_for()
    assert order()['delivered']
    assert not seller.leaks and not buyer.leaks
    assert seller.events.count(('/api/community', 428)) >= 1
    assert seller.events.count(('/api/transfer', 428)) >= 1
    assert buyer.events.count(('/api/transfer', 428)) >= 2
    print('PASS verified exact URL after delivery, explicit receipt, no external navigation', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--isolated', required=True, action='store_true')
    parser.add_argument('--draft', action='store_true')
    parser.add_argument('--login-only', action='store_true')
    parser.add_argument('--resume-after-refusal', action='store_true')
    parser.add_argument('--transfer', action='store_true')
    args = parser.parse_args()
    if not __debug__:
        raise SystemExit('Assertions required')
    isolated()
    with sync_playwright() as pw, actor(pw, 'seller') as seller:
        seller.verify_download()
        seller.login(reject=True)
        if args.login_only:
            return
        with actor(pw, 'buyer') as buyer:
            buyer.login()
            assert seller.did != buyer.did
            assert seller.state()['did'] == seller.did
            print('PASS independent wallet profiles and sessions', flush=True)
            trade(seller, buyer, resume=args.resume_after_refusal)
            wallet_review(seller, buyer, transfer=args.transfer)
            seller.reconnect()
    if args.draft:
        with sync_playwright() as pw, actor(pw, 'guest') as guest:
            guest.signed_draft()


if __name__ == '__main__':
    main()
