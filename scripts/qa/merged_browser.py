"""Offline UI checks for the unified Chrome wallet. Set CHROME_BIN to Chrome for Testing.

All pages and wallet responses are local fixtures served by Playwright. The sole
allowed POST is a simulated identity lookup. No connection, signing or transaction
approval is granted. The temporary browser profile and clipboard are disposable.
"""
from decimal import Decimal
import json
import os
from pathlib import Path
import re
import secrets
import sys
import tempfile
import traceback
from urllib.parse import parse_qs, unquote, urlsplit

from playwright.sync_api import expect, sync_playwright


DIST = Path(__file__).resolve().parents[2] / 'wallet' / 'dist-unified'
EXT_ID = 'bpapooifejpapdoniekijamckafeijom'
EXT = 'chrome-extension://' + EXT_ID + '/'
SITE = 'http://127.0.0.1:4178'
DENIED_SITE = 'http://127.0.0.1:4179'
COMMUNITY = SITE + '/api/extension/v1/'
REMOTE = 'https://wallet.xchain-team.workers.dev/v1/'
FAUCET = 'https://faucet.xchain-team.workers.dev/'
STATUS = dict(
    network='xctest2', height=3000, feePerKb=1000, dust=3829, tip='7d' * 32,
    genesis='514f3100cc9c337459762a37d658d8c646fadc1b9aa57a282ab6372f00f24d9e',
    checkpoint='eb3ff50ffac03f757d5d0d509c9490b299fe24fa843622f079f78607a1b08224',
    teamAnchor='59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6',
)


def check_manifest():
    manifest = json.loads((DIST / 'manifest.json').read_text())
    assert manifest['version'] == '2.2.7' and manifest['manifest_version'] == 3
    assert manifest['action']['default_popup'] == 'index.html'
    assert manifest['externally_connectable']['matches'] == [SITE + '/*']
    assert set(manifest['host_permissions']) == {
        SITE + '/*', 'https://wallet.xchain-team.workers.dev/*', 'http://127.0.0.1:24972/*'}
    assert manifest['key'] == json.loads((DIST.parent / 'dist-team/manifest.json').read_text())['key']


def digest(address, kind):
    """Decode only the public address payload for fixture output scripts."""
    prefix, payload = address.split(':')
    assert prefix == 'xctesttwo' and len(payload) == 61
    alphabet = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
    bits = ''.join(format(alphabet.index(c), '05b') for c in payload[:-8])
    assert len(bits) == 265 and bits[-1] == '0' and int(bits[:8], 2) == kind
    return format(int(bits[8:-1], 2), '064x')


class Offline:
    def __init__(self, password):
        self.ordinary = self.protocol = self.daily = None
        self.password = password
        self.bad_network = {}
        self.bad_status = False
        self.registration = None
        self.events = []
        self.violations = []

    def intercept(self, route):
        try:
            return self.respond(route)
        except Exception as exc:
            # Never include the request URL, body, addresses or typed values in logs.
            self.violations.append((type(exc).__name__, traceback.extract_tb(exc.__traceback__)[-1].lineno))
            route.abort()

    def respond(self, route):
        rq = route.request
        url = rq.url
        payload = unquote(url) + json.dumps(rq.headers) + (rq.post_data or '')
        assert self.password not in payload
        assert not any(word in payload for word in ('privateKey', 'seedPhrase', 'ciphertext'))
        assert 'cookie' not in rq.headers and 'authorization' not in rq.headers
        if url in (SITE + '/', DENIED_SITE + '/', FAUCET):
            assert rq.method == 'GET' and rq.resource_type == 'document'
            if url == FAUCET:
                assert all(not item or item not in payload for item in (self.ordinary, self.protocol, self.daily))
                self.events.append('faucet')
            return route.fulfill(content_type='text/html',
                                 body='<title>Offline fixture</title><link rel="icon" href="data:,">')
        local = url.startswith(COMMUNITY)
        assert local or url.startswith(REMOTE)
        assert rq.headers.get('x-web3ai-wallet') == ('2.2' if local else None)
        if local and url == COMMUNITY + 'status':
            assert rq.method == 'GET'
            self.events.append('status')
            return route.fulfill(json={**STATUS, 'checkpoint': 'ab' * 32} if self.bad_status else STATUS)
        if local and url == COMMUNITY + 'protocol/check':
            assert rq.method == 'POST' and self.protocol
            params = rq.post_data_json
            assert set(params) == {'account', 'action', 'params', 'publicKey', 'refundPublicKey'}
            assert params.pop('action') == 'connect' and params.pop('params') == {}
            assert params['account']['keys'][0] == self.daily and self.ordinary not in payload
            self.events.append('identity')
            state = {'registered':'active', 'pending-id':'pending'}.get(self.registration, 'unregistered')
            return route.fulfill(json=dict(
                **params, network='xctest2', height=STATUS['height'], tip=STATUS['tip'],
                address=self.protocol, did='ed' * 32 if state == 'active' else None, status=state))
        prefix = (COMMUNITY if local else REMOTE) + 'wallet/'
        assert rq.method == 'GET' and not rq.post_data and url.startswith(prefix)
        address = unquote(url[len(prefix):].split('?')[0])
        ordinary_script = '76a820' + digest(address, 35) + '88bd'
        if self.registration and local and address != self.ordinary:
            assert '?' not in url and digest(address, 35) == self.daily
            assert self.daily_address in (None, address)
            self.daily_address = address
            count = {'deposited':1, 'duplicate':2}.get(self.registration, 0)
            coins = [dict(amount=150_000, txid=value * 32, vout=0, script=ordinary_script)
                     for value in ['aa', 'ab'][:count]]
            self.events.append('daily')
            return route.fulfill(json=dict(
                **STATUS, address=address, available=count * 150_000, utxos=coins,
                pending=150_000 if self.registration == 'pending-daily' else 0, immature=0, history=[]))
        if self.ordinary is None:
            assert not local
            self.ordinary = address
        assert self.ordinary == address
        query = urlsplit(url).query
        ordinary = dict(amount=123_000_000, txid='aa' * 32, vout=0, script=ordinary_script)
        snapshot = dict(
            **STATUS, address=address, available=ordinary['amount'], pending=50_000_000,
            immature=60_000_000, history=[], utxos=[ordinary])
        snapshot.update(self.bad_network)
        if local:
            assert self.protocol and self.daily
            assert parse_qs(query, strict_parsing=True, keep_blank_values=True) == {
                'account': [self.protocol], 'daily': [self.daily]}
            script = 'aa20' + digest(self.protocol, 11) + '87'
            income = dict(amount=77_000_000, txid='bb' * 32, vout=1, script=script)
            held = dict(amount=30_000_000, txid='cc' * 32, vout=0, script=script)
            snapshot.update(account=self.protocol, available=200_000_000,
                            utxos=[ordinary, income], reserved=[held], locked=40_000_000)
            if self.registration:
                assert self.registration in ('empty', 'incoming', 'quote')
                inputs = [ordinary] if self.registration == 'quote' else []
                snapshot.update(available=sum(c['amount'] for c in inputs), utxos=inputs,
                                reserved=[], locked=0, immature=0,
                                pending=1_000_000 if self.registration == 'incoming' else 0)
        else:
            assert not query and '?' not in url
            assert all(not item or item not in payload for item in (self.protocol, self.daily))
        self.events.append('community' if local else 'remote')
        return route.fulfill(json=snapshot)

    def clean(self):
        if self.violations:
            print('Intercepted unexpected operation', self.violations[:3], flush=True)
            raise AssertionError('Unexpected operation')


def button(page, name):
    return page.get_by_role('button', name=name, exact=True)


def create(page, network):
    page.goto(EXT + 'index.html')
    button(page, '创建钱包').click()
    for name in ('pass', 'repeat'):
        page.locator('input[name="' + name + '"]').fill(network.password)
    button(page, '创建并加密').click()
    page.get_by_role('heading', name='保存通用钱包备份').wait_for()
    ordinary, protocol = page.locator('main code').all_text_contents()
    assert ordinary != protocol and network.ordinary in (None, ordinary)
    digest(ordinary, 35)
    digest(protocol, 11)
    network.ordinary, network.protocol = ordinary, protocol
    # Only the public daily key hash of this just-created temporary profile.
    network.daily = page.evaluate("""async () =>
        (await chrome.storage.local.get('unifiedWallet')).unifiedWallet.protocol.keys.account.keys[0]""")
    assert re.fullmatch('[0-9a-f]{64}', network.daily)
    button(page, '进入钱包').click()
    assert all(event == 'remote' for event in network.events)


def verify_home(page, network, mode):
    local = mode == 'community'
    expect(page.locator('#wallet-route')).to_have_value(mode)
    expect(page.locator('#wallet-route option:checked')).to_have_text(
        '本机社区 · 合并余额' if local else '官方远程 · 普通收款')
    expect(page.locator('header .badge')).to_have_text('团队链 · 社区' if local else '团队链 · 远程')
    expect(page.locator('.amount strong')).to_have_text('2' if local else '1.23')
    expect(button(page, '转账')).to_be_enabled()
    # Remote service has no order visibility. Missing figures must not appear to be zero.
    expect(page.locator('.breakdown b')).to_have_text(['0.3', '0.4', '0.5'] if local else ['—', '—', '0.5'])
    caption = page.locator('.balance .cap').inner_text()
    assert ('普通收款' not in caption if local else '普通收款' in caption) and '可用余额' in caption
    details = page.locator('details.funds')
    if details.get_attribute('open') is None:
        details.locator('summary').click()
    body = details.inner_text()
    if local:
        assert '可用余额包含普通收款和已确认的应用收入' in body and 'cc' * 32 in body
    else:
        assert '仅向官方服务查询普通收款地址' in body and 'cc' * 32 not in body
    assert '0.6 测试币' in body
    details.locator('summary').click()
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    assert network.events[-1] == mode
    network.clean()


def change_route(page, network, mode):
    n = len(network.events)
    page.locator('#wallet-route').select_option(mode)
    verify_home(page, network, mode)
    assert network.events[n:] and set(network.events[n:]) == {mode}


def reopen(page, network, mode):
    # Check the saved route before any additional user interaction. In particular,
    # reopening in community mode must not send an initial remote balance query.
    n = len(network.events)
    page.reload()
    page.locator('input[name="pass"]').fill(network.password)
    button(page, '解锁').click()
    verify_home(page, network, mode)
    assert network.events[n:] and set(network.events[n:]) == {mode}


def reject_network(page, network, mode, invalid):
    n = len(network.events)
    network.bad_network = invalid
    button(page, '刷新').click()
    page.get_by_text(re.compile('网络或区块校验失败')).wait_for()
    expect(button(page, '转账')).to_be_disabled()
    assert network.events[n:] and set(network.events[n:]) == {mode}
    network.bad_network = {}
    button(page, '刷新').click()
    verify_home(page, network, mode)


def open_tab(ctx, page, control, target):
    # chrome.tabs.create can start navigating before Playwright has attached
    # its interceptor. Defer only that navigation until the new tab is routed.
    # Keep the actual extension-supplied URL, including any query or fragment.
    page.evaluate("""() => {
        const create = chrome.tabs.create.bind(chrome.tabs);
        window.destination = null;
        chrome.tabs.create = async options => {
            chrome.tabs.create = create;
            const tab = await create({...options, url: 'about:blank'});
            window.destination = {id: tab.id, url: options.url};
            return tab;
        }
    }""")
    with ctx.expect_page() as event:
        control.click()
    tab = event.value
    page.wait_for_function('window.destination !== null')
    assert page.evaluate('new URL(window.destination.url).href') == target
    page.evaluate("""async () => {
        const {id, url} = window.destination;
        await chrome.tabs.update(id, {url});
    }""")
    tab.wait_for_url(target)
    assert tab.title() == 'Offline fixture' and tab.url == target
    return tab


def faucet(ctx, page, network):
    # Keep the host clipboard untouched, including when testing a permission failure.
    page.evaluate("""() => {
        Object.defineProperty(navigator, 'clipboard', {value: {
            writeText: async text => {
                if (window.denyCopy) throw Error('No clipboard permission');
                window.copied = text;
            }
        }});
    }""")
    tab = open_tab(ctx, page, button(page, '领取测试币'), FAUCET)
    assert page.evaluate('window.copied') == network.ordinary
    tab.close()
    page.bring_to_front()
    page.evaluate('window.denyCopy = true')
    before = network.events.count('faucet')
    button(page, '领取测试币').click()
    page.get_by_text(re.compile('自动复制失败')).wait_for()
    expect(page.locator('code.address')).to_have_text(network.ordinary)
    assert network.events.count('faucet') == before
    button(page, '返回').click()
    network.clean()


def registration(ctx, page, network):
    network.daily_address = None
    network.registration = 'empty'
    start = len(network.events)
    page.get_by_role('button', name=re.compile('领取测试币与登记 DID')).click()
    heading = page.get_by_role('heading', name='首次登记 DID')
    expect(heading).to_be_visible()
    expect(page.locator('main .panel code')).to_have_text(network.ordinary)
    assert network.events[start:] == ['status','identity','daily','community']
    # Reuse the disposable clipboard installed by faucet(), with a fresh value.
    page.evaluate('window.denyCopy = false; window.copied = null')
    before = len(network.events)
    tab = open_tab(ctx, page, button(page, '复制地址并领取测试币'), FAUCET)
    assert page.evaluate('window.copied') == network.ordinary
    tab.close()
    page.bring_to_front()
    check = button(page, '重新检查')
    expect(check).to_be_enabled()
    assert network.events[before:] in (['faucet'], ['faucet','status','identity','daily','community'])
    expect(button(page, '切换到本机社区继续')).to_have_count(0)
    confirm = button(page, '确认签名并发送')
    expect(check).to_be_enabled()
    lookup = ['status', 'identity']
    daily = lookup + ['daily']
    funds = daily + ['community']
    for scenario, notice, events in [
        ('registered', 'DID 已登记', lookup),
        ('pending-id', '身份登记待核实', lookup),
        ('deposited', '登记款已到账', daily),
        ('duplicate', '已有多笔登记款', daily),
        ('pending-daily', '已有交易待确认', daily),
        ('empty', '余额不足，请先领取测试币', funds),
        ('incoming', '测试币到账中', funds),
    ]:
        network.registration = scenario
        start = len(network.events)
        check.click()
        expect(page.locator('main [role=status], main [role=alert]')).to_contain_text(notice)
        expect(confirm).to_have_count(0)
        expect(button(page, '复制地址并领取测试币')).to_have_count(int(scenario == 'empty'))
        expect(check).to_be_enabled()
        assert network.events[start:] == events
        network.clean()
    network.registration = 'quote'
    start = len(network.events)
    check.click()
    expect(confirm).to_be_enabled()
    expect(page.locator('main .big')).to_have_text('0.0015 测试币')
    expect(page.locator('main .panel code')).to_have_text(network.daily_address)
    assert network.daily_address not in (network.ordinary, network.protocol)
    assert digest(network.daily_address, 35) == network.daily
    fields = page.locator('main form .row strong').all_text_contents()
    assert fields[0] == '团队测试链 · xctest2' and fields[-1] == '普通收款'
    fee, change, total = [Decimal(value.split()[0]) for value in fields[1:4]]
    assert fee > 0 and total == Decimal('0.0015') + fee and change + total == Decimal('1.23')
    # Never approve. All writes including preflight and broadcast are rejected by the interceptor.
    button(page, '取消转账').click()
    expect(heading).to_be_visible()
    assert network.events[start:] == funds
    assert page.evaluate("""async () => !Object.keys(await chrome.storage.local.get(null))
        .some(k => k.startsWith('xchain.auth.') || k === 'sending')""")
    network.clean()
    network.registration = None
    button(page, '返回').click()
    verify_home(page, network, 'remote')


def origin_policy(ctx, page, network):
    site = open_tab(ctx, page, page.get_by_role('button', name=re.compile('数据市场')), SITE + '/')

    def connect(origin, chain='xctest2', action='connect', params=None):
        site.goto(origin + '/')
        request = dict(v=1, id=secrets.token_hex(16), network=chain, action=action, params=params or {})
        site.evaluate("""([id, request]) => {
            window.answer = (async () => {
                try { return await chrome.runtime.sendMessage(id, request) }
                catch { return null }
            })()
        }""", [EXT_ID, request])
        return request['id']

    def answer():
        return site.evaluate("""() => Promise.race([
            window.answer, new Promise((_, reject) => setTimeout(() => reject(Error('No reply')), 12000))
        ])""")

    n = network.events.count('identity')
    for action in ('registrationStatus', 'openRegistration'):
        for args, code in [({},'DENIED'), ({'address':'invalid'},'INVALID'), ({'amount':150000},'INVALID')]:
            uid = connect(SITE, action=action, params=args)
            reply = answer()
            assert reply['id']==uid and not reply['ok'] and reply['error']['code']==code
    connect(DENIED_SITE)
    reply = answer()
    assert reply is None or (reply['ok'] is False and reply['error']['code'] == 'ORIGIN')
    uid = connect(SITE, 'wrong-network')
    reply = answer()
    assert reply['id'] == uid and reply['ok'] is False and reply['error']['code'] == 'NETWORK'
    assert network.events.count('identity') == n

    network.bad_status = True
    with ctx.expect_page() as event:
        uid = connect(SITE)
    rejected = event.value
    expect(rejected.locator('#retry')).to_be_visible()
    expect(rejected.locator('#approve')).to_be_hidden()
    rejected.locator('#dismiss').click()
    reply = answer()
    assert reply['id'] == uid and reply['ok'] is False and reply['error']['code'] == 'DENIED'
    assert network.events.count('identity') == n and 'status' in network.events
    network.bad_status = False

    with ctx.expect_page() as event:
        uid = connect(SITE)
    popup = event.value
    popup.wait_for_url(re.compile('^' + re.escape(EXT + 'protocol.html#')))
    popup.locator('#reject').wait_for()
    expect(popup.locator('#mode')).to_contain_text('团队测试链 · 社区服务')
    expect(popup.locator('#origin')).to_have_text(SITE)
    expect(popup.locator('#title')).to_have_text('连接网页')
    expect(popup.locator('#rows')).to_contain_text(network.protocol)
    assert network.events.count('identity') == n + 1 and 'status' in network.events
    assert not popup.locator('#password').input_value()
    popup.locator('#reject').click()
    reply = answer()
    assert reply['id'] == uid and reply['ok'] is False and reply['error']['code'] == 'DENIED'
    assert 'result' not in reply
    site.close()
    network.clean()


def run(ctx):
    network = Offline(secrets.token_hex(20))
    ctx.route(re.compile(r'^https?://'), network.intercept)
    ctx.set_default_timeout(24000)
    worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
    assert worker.url == EXT + 'protocol-unified-2.2.7.js'
    page = ctx.new_page()
    page.on('download', lambda _: network.violations.append(('download', 0)))
    page.on('pageerror', lambda _: network.violations.append(('pageerror', 0)))
    try:
        create(page, network)
        verify_home(page, network, 'remote')
        assert set(network.events) == {'remote'}
        print('PASS 2.2.7 loaded, fresh wallet and ordinary-only remote balance', flush=True)
        faucet(ctx, page, network)
        assert network.events.count('faucet') == 1
        print('PASS faucet uses only the ordinary address via clipboard; denied copy stays local', flush=True)
        registration(ctx, page, network)
        print('PASS DID faucet, registered/pending identity, existing/duplicate/pending deposits, '
              'empty/incoming funds and ordinary-only quote cancellation without writes', flush=True)
        reject_network(page, network, 'remote', dict(network='wrong-network'))
        reject_network(page, network, 'remote', dict(teamAnchor='de' * 32))
        print('PASS remote rejects wrong network and team anchor', flush=True)
        change_route(page, network, 'community')
        reopen(page, network, 'community')
        reject_network(page, network, 'community', dict(lab=True, checkpoint=None, teamAnchor=None))
        reject_network(page, network, 'community', dict(genesis='00' * 32))
        print('PASS community-only combined balance, excluded holds and locks, wrong-chain refusal', flush=True)
        change_route(page, network, 'remote')
        reopen(page, network, 'remote')
        # Website connection checks always use the community bridge, regardless
        # of the selected route for everyday transfers and balances.
        origin_policy(ctx, page, network)
        assert page.evaluate("""async () => !Object.keys(await chrome.storage.local.get(null))
            .some(k => k.startsWith('xchain.auth.') || k === 'sending')""")
        print('PASS 4178-only connection, versioned local status and identity, rejection without grant', flush=True)
        page.bring_to_front()
        expect(page.locator('#wallet-route')).to_have_value('remote')
        assert 'community' in network.events and 'remote' in network.events
        print('PASS back to ordinary-only remote balance; no external identity, signatures or writes', flush=True)
    finally:
        network.clean()


def main():
    if not __debug__:
        raise RuntimeError('Assertions required')
    check_manifest()
    chrome = Path(os.environ['CHROME_BIN'])
    assert chrome.is_file() and chrome.is_absolute()
    with tempfile.TemporaryDirectory(prefix='unified-offline-') as tmp, sync_playwright() as pw:
        ctx = pw.chromium.launch_persistent_context(
            str(Path(tmp) / 'chrome'), executable_path=str(chrome), headless=True,
            viewport={'width': 390, 'height': 600}, accept_downloads=False,
            args=[
                '--disable-extensions-except=' + str(DIST), '--load-extension=' + str(DIST),
                '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=http://127.0.0.1:1',
                '--proxy-bypass-list=<-loopback>', '--disable-background-networking',
                '--disable-sync', '--disable-component-update', '--no-first-run', '--disable-quic',
            ])
        try:
            run(ctx)
        finally:
            ctx.close()


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        frames = [f for f in traceback.extract_tb(exc.__traceback__) if f.filename == __file__]
        print('FAIL', type(exc).__name__, [(f.name, f.lineno) for f in frames], flush=True)
        sys.exit(1)
