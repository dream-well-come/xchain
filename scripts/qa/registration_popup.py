"""Exercise real Chrome registration review using an offline, disposable wallet.

Set CHROME_BIN as in merged_browser.py and use Python with Playwright and the
team SDK. Only a read-only site connection and a fixture login succeed. A fake previous output
and a simulated tip change exercise the pre-signing review. Every registration
must end without a signature. Playwright supplies all HTTP(S) responses.
"""
import json
import os
from pathlib import Path
import re
import secrets
import sys
import tempfile
from time import monotonic
import traceback
from unittest.mock import patch

from playwright.sync_api import Error, expect, sync_playwright
from xchain import Transaction, TxOutput, p2pqh
from xchain.protocol import Account, Coin, CREDENTIAL

from merged_browser import COMMUNITY, DIST, EXT, EXT_ID, SITE, STATUS, Offline, check_manifest, create

sys.path.insert(0, str(DIST.parents[1] / 'market/community/rc2'))
from web_proof import check_message

REVIEW = ['status', 'identity', 'inspect']


class Review(Offline):
    mode = 'ready'
    pending = None

    def release_pending(self):
        if self.pending is not None:
            try:
                self.pending.abort('timedout')
            except Error:
                # Chrome may already have removed the request on popup close.
                pass
            self.pending = None

    def prepare(self, snapshot):
        assert snapshot['address'] == self.protocol and snapshot['status'] == 'unregistered'
        self.keys = {k: snapshot[k] for k in ('account', 'publicKey', 'refundPublicKey')}
        account = self.keys['account']
        owner = Account(tuple(bytes.fromhex(key) for key in account['keys']), account['delay'])
        source = TxOutput(150_000, p2pqh(bytes.fromhex(snapshot['publicKey'])))
        coin = Coin('ac' * 32, 0, source)
        tx = Transaction((coin.input(),), (
            TxOutput(CREDENTIAL, owner.identity_lock), TxOutput(0, owner.registration.script)))
        self.params = dict(registration=dict(raw=tx.serialize().hex(),
                                            prevout=dict(amount=source.amount, script=source.script.hex())))
        self.digest = tx.sighash(0, source).hex()

    def respond(self, route):
        rq = route.request
        if rq.url != COMMUNITY + 'protocol/check' or not rq.post_data_json.get('params'):
            return super().respond(route)
        assert rq.method == 'POST' and rq.headers.get('x-web3ai-wallet') == '2.2'
        assert not {'cookie', 'authorization'}.intersection(rq.all_headers())
        assert rq.post_data_json == dict(action='connect', params=self.params, **self.keys)
        assert self.password not in json.dumps(rq.all_headers()) + rq.post_data
        self.events.append('inspect')
        if self.mode == 'delay':
            self.pending = route  # leave request pending until cancellation or the wallet's own timeout
            return
        if self.mode == 'offline':
            return route.abort('connectionfailed')
        if self.mode == 'busy':
            return route.fulfill(status=503, json={'code': 'UNAVAILABLE'})
        if self.mode == 'limited':
            self.mode = 'ready'
            return route.fulfill(status=429, headers={'Retry-After': '0'}, body='')
        fork = self.mode in ('fork', 'once')
        if self.mode == 'once':
            self.mode = 'ready'
        return route.fulfill(json=dict(height=STATUS['height'],
                                       tip='de' * 32 if fork else STATUS['tip'],
                                       digest='00' * 32 if self.mode == 'mismatch' else self.digest))


def request(ctx, site, params, action='connect'):
    uid = secrets.token_hex(16)
    data = dict(v=1, id=uid, network='xctest2', action=action, params=params)
    with ctx.expect_page() as event:
        site.evaluate("""([id, request]) => {
            window.responded = false
            window.reply = chrome.runtime.sendMessage(id, request).then(result => {
                window.responded = true
                return result
            })
        }""", [EXT_ID, data])
    popup = event.value
    popup.wait_for_url(re.compile('^' + re.escape(EXT + 'protocol.html#')))
    return uid, popup


def answer(site, uid, error=None):
    reply = site.evaluate("""() => Promise.race([
        window.reply, new Promise((_, reject) => setTimeout(() => reject(Error('No reply')), 10000))
    ])""")
    assert reply['id'] == uid and reply['ok'] is (error is None)
    if error:
        assert reply['error']['code'] == error and 'result' not in reply
    else:
        return reply['result']


def grant_read_only(ctx, site, network):
    # No registration is requested by either read-only connection.
    start = len(network.events)
    uid, popup = request(ctx, site, {})
    expect(popup.locator('#title')).to_have_text('连接网页')
    expect(popup.locator('#origin')).to_have_text(SITE)
    expect(popup.locator('#rows')).to_contain_text(network.protocol)
    expect(popup.locator('#approve')).to_have_text('允许连接')
    assert network.events[start:] == ['status', 'identity']
    popup.locator('#password').fill(network.password)
    popup.get_by_role('button', name='允许连接', exact=True).click()
    snapshot = answer(site, uid)
    assert network.events[start:] == ['status', 'identity'] * 2
    if network.registration == 'registered':
        assert snapshot['status'] == 'active' and snapshot['did'] == 'ed' * 32
        assert all(snapshot[key] == value for key, value in network.keys.items())
    else:
        network.prepare(snapshot)
    network.clean()


def check_ready(popup, network):
    expect(popup.locator('#form')).to_be_visible(timeout=15000)
    expect(popup.locator('#title')).to_contain_text('登记')
    expect(popup.locator('#origin')).to_have_text(SITE)
    expect(popup.locator('#approve')).to_contain_text('登记')
    expect(popup.locator('#approve')).to_be_enabled()
    expect(popup.locator('#dismiss')).to_be_hidden()
    expect(popup.locator('#retry')).to_be_hidden()
    assert not popup.locator('#password').input_value()
    rows = popup.locator('#rows')
    expect(rows).to_contain_text(f"第 {STATUS['height']} 块")
    for value in (network.protocol, 'ac' * 32 + ':0', '0.0015 测试币', '0.0005 测试币', '0.001 测试币'):
        expect(rows).to_contain_text(value)
    assert rows.locator('dt', has_text='身份凭证').count() == 1
    assert popup.evaluate('document.documentElement.scrollWidth <= innerWidth')


def retryable(popup, mode):
    expect(popup.locator('#retry')).to_have_text('重新检查', timeout=20000)
    expect(popup.locator('#retry')).to_be_visible()
    expect(popup.locator('#dismiss')).to_have_text('取消')
    expect(popup.locator('#dismiss')).to_be_visible()
    expect(popup.locator('#form')).to_be_hidden()
    reason = '网络或区块记录不一致' if mode == 'fork' else '暂时无法连接社区或链上服务'
    expect(popup.locator('#notice')).to_contain_text(reason)
    expect(popup.locator('#notice')).to_contain_text('本次尚未签名')
    assert not popup.locator('#password').input_value()


def changed_tip(ctx, site, network, mode):
    network.mode = 'ready'
    start = len(network.events)
    uid, popup = request(ctx, site, network.params)
    check_ready(popup, network)
    assert network.events[start:] == REVIEW
    popup.locator('#password').fill(network.password)
    # A new block, a same-height reorg, a transient mismatch returning to the
    # original tip and a persistent fork must all invalidate the first consent.
    expected = {'next': 2, 'reorg': 2, 'once': 3, 'fork': 4, 'twice': 3, 'expired': 2}
    height = STATUS['height'] + int(mode in ('next', 'fork', 'twice', 'expired'))
    tip = STATUS['tip'] if mode == 'once' else 'bc' * 32
    with patch.dict(STATUS, height=height, tip=tip):
        if mode in ('once', 'fork'):
            network.mode = mode
        popup.locator('#approve').click()
        if mode == 'fork':
            retryable(popup, 'fork')
            assert network.events[start:] == REVIEW * 3 and not site.evaluate('window.responded')
            network.mode = 'ready'
            popup.locator('#retry').click()
        message = '已重新核对' if mode == 'once' else '区块已更新'
        expect(popup.locator('#error')).to_contain_text(message, timeout=15000)
        if mode == 'fork':
            expect(popup.locator('#error')).to_contain_text('请再次输入钱包密码并确认')
        else:
            expect(popup.locator('#error')).to_contain_text('无需重输密码')
            expect(popup.locator('#error')).to_contain_text('20 秒')
            expect(popup.locator('#password')).to_be_hidden()
            expect(popup.locator('#approve')).to_be_enabled()
        check_ready(popup, network)
        assert not site.evaluate('window.responded')
        if mode == 'twice':
            with patch.dict(STATUS, height=height + 1, tip='df' * 32):
                popup.locator('#approve').click()
                answer(site, uid, 'NETWORK')
        elif mode == 'expired':
            started = monotonic()
            site.wait_for_function('window.responded', timeout=30000)
            assert monotonic() - started >= 18
            answer(site, uid, 'EXPIRED')
        else:
            popup.locator('#reject').click()
            answer(site, uid, 'DENIED')
        network.clean()
        assert network.events[start:] == REVIEW * expected[mode]
    print('PASS', mode, 'during registration review, no signed response', flush=True)


def login_after_tip_change(ctx, site, home, network):
    # Reconnect the same disposable account with a simulated active identity.
    home.reload()
    revoke = home.locator('[data-revoke]')
    expect(revoke).to_have_attribute('data-revoke', SITE)
    revoke.click()
    expect(revoke).to_have_count(0)
    network.registration = 'registered'
    grant_read_only(ctx, site, network)
    start = len(network.events)
    digest = secrets.token_bytes(32)
    uid, popup = request(ctx, site, dict(purpose='session', digest=digest.hex()), 'signMessage')
    expect(popup.locator('#title')).to_have_text('登录身份验证')
    expect(popup.locator('#origin')).to_have_text(SITE)
    expect(popup.locator('#notice')).to_contain_text('不支付资金')
    expect(popup.locator('#rows')).to_contain_text('ed' * 32)
    expect(popup.locator('#approve')).to_have_text('确认登录')
    popup.locator('#password').fill(network.password)
    with patch.dict(STATUS, height=STATUS['height'] + 1, tip='dc' * 32):
        popup.locator('#approve').click()
        expect(popup.locator('#error')).to_contain_text('无需重输密码', timeout=15000)
        expect(popup.locator('#rows')).to_contain_text(f"第 {STATUS['height']} 块")
        expect(popup.locator('#password')).to_be_hidden()
        assert not popup.locator('#password').input_value() and not site.evaluate('window.responded')
        popup.get_by_role('button', name='确认登录', exact=True).click()
        result = answer(site, uid)
    assert set(result) == {'publicKey', 'signature'} and result['publicKey'] == network.keys['publicKey']
    assert check_message(bytes.fromhex(result['publicKey']), digest, bytes.fromhex(result['signature']),
                         'session', SITE.encode('ascii'))
    assert network.events[start:] == ['status', 'identity'] * 3
    network.clean()


def exercise(ctx, network):
    home = ctx.new_page()
    create(home, network)
    expect(home.locator('.amount strong')).to_have_text('1.23')
    # Stop the independent home-screen balance poll during long registration checks.
    home.goto(EXT + 'protocol.html')
    site = ctx.new_page()
    site.goto(SITE + '/')
    assert site.title() == 'Offline fixture'
    grant_read_only(ctx, site, network)
    print('PASS disposable wallet and fixture-only public connection', flush=True)

    for mode in ('ready', 'limited', 'once', 'fork', 'busy', 'offline', 'mismatch', 'delay', 'cancel'):
        network.mode = 'delay' if mode == 'cancel' else mode
        network.pending = None
        start = len(network.events)
        uid, popup = request(ctx, site, network.params)
        expected = REVIEW * (2 if mode in ('once', 'fork') else 1)
        error = 'DENIED'
        if mode in ('ready', 'limited', 'once'):
            if mode == 'limited':
                expected.append('inspect')
            check_ready(popup, network)
            popup.locator('#reject').click()
        elif mode == 'mismatch':
            error = 'MISMATCH'
        else:
            if mode in ('cancel', 'delay'):
                # Wait for the final read-only check. Do not alter the browser clock.
                expect(popup.locator('#notice')).to_contain_text('正在核对 DID 登记交易和手续费')
                expect(popup.locator('#dismiss')).to_be_visible()
                expect(popup.locator('#form')).to_be_hidden()
                expect(popup.locator('#retry')).to_be_hidden()
            if mode == 'cancel':
                popup.locator('#dismiss').click()
            else:
                retryable(popup, mode)
                assert network.events[start:] == expected
                assert not site.evaluate('window.responded')
                if mode == 'delay':
                    assert network.pending is not None
                    network.release_pending()
                network.mode = 'ready'
                popup.locator('#retry').click()
                check_ready(popup, network)
                popup.locator('#reject').click()
                expected += REVIEW
        answer(site, uid, error)
        network.release_pending()
        network.clean()
        assert network.events[start:] == expected
        print('PASS', mode, '→', error, 'without registration approval', flush=True)
    # Count approved responses without recording any of their contents.
    worker = ctx.service_workers[0]
    worker.evaluate("""() => {
        self.qaApprovals = 0
        chrome.runtime.onMessage.addListener(message => {
            if (message.kind === 'approve') self.qaApprovals++
        })
    }""")
    for mode in ('next', 'reorg', 'once', 'fork', 'twice', 'expired'):
        changed_tip(ctx, site, network, mode)
        assert worker.evaluate('self.qaApprovals') == 0
    login_after_tip_change(ctx, site, home, network)
    assert worker.evaluate('self.qaApprovals') == 2  # connection grant and a single login signature
    print('PASS active session after tip change, one password entry and one verified login proof', flush=True)
    assert home.evaluate("""async () => (await chrome.storage.local.get('sending')).sending === undefined""")


def main():
    if not __debug__:
        raise RuntimeError('Assertions required')
    check_manifest()
    chrome = Path(os.environ['CHROME_BIN'])
    assert chrome.is_file() and chrome.is_absolute()
    with tempfile.TemporaryDirectory(prefix='registration-offline-') as tmp, sync_playwright() as pw:
        ctx = pw.chromium.launch_persistent_context(
            str(Path(tmp) / 'chrome'), executable_path=str(chrome), headless=True,
            viewport={'width': 390, 'height': 600}, accept_downloads=False,
            args=[
                '--disable-extensions-except=' + str(DIST), '--load-extension=' + str(DIST),
                '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=http://127.0.0.1:1',
                '--proxy-bypass-list=<-loopback>', '--disable-background-networking',
                '--disable-sync', '--disable-component-update', '--no-first-run', '--disable-quic',
            ])
        network = Review(secrets.token_hex(20))
        try:
            ctx.route(re.compile(r'^https?://'), network.intercept)
            ctx.set_default_timeout(20000)
            worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
            assert worker.url == EXT + 'protocol-unified-2.2.7.js'
            exercise(ctx, network)
        finally:
            network.release_pending()
            ctx.close()
            network.clean()


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        frames = [f for f in traceback.extract_tb(exc.__traceback__) if f.filename == __file__]
        print('FAIL', type(exc).__name__, [(f.name, f.lineno) for f in frames], flush=True)
        sys.exit(1)
