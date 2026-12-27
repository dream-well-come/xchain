"""Offline UI regression. Requires LEGACY_WALLET (the previous extension source).

Each scenario uses synthetic encrypted storage in a disposable Chromium profile.
HTTP(S) is intercepted, and proxy/DNS rules also deny external connections.
No credentials, backups or profile paths are reported.
"""
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile
from urllib.parse import parse_qs, unquote, urlsplit

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parents[1]
LEGACY = """
import { readFileSync } from 'node:fs'
import { protect } from './src/vault.ts'
import { encodeDigest } from './src/core.ts'
import { createWallet } from './src/protocol/keys.ts'
import { address } from './src/protocol/check.ts'
const {api, ordinary, protocol} = JSON.parse(readFileSync(0, 'utf8'))
globalThis.__API__ = api
const seed = crypto.getRandomValues(new Uint8Array(32))
try {
  const vault = await protect(seed, ordinary)
  const protocolWallet = await createWallet(protocol, protocol, 2160)
  const destination = encodeDigest(crypto.getRandomValues(new Uint8Array(32)), 35)
  process.stdout.write(JSON.stringify({vault, protocolWallet, destination, address: address(protocolWallet.keys.account)}))
} finally { seed.fill(0) }
"""


def legacy_inputs(api, ordinary, protocol):
    folder = Path(os.environ['LEGACY_WALLET']).resolve()
    assert folder != HERE and (folder / 'src/protocol/keys.ts').is_file()
    result = subprocess.run(
        ['node', '--import', 'tsx', '--input-type=module', '--eval', LEGACY],
        cwd=folder, capture_output=True, text=True, check=True,
        input=json.dumps(dict(api=api, ordinary=ordinary, protocol=protocol)),
    )
    return json.loads(result.stdout)


def test_unified_main():
    extension = Path(os.environ.get('EXTENSION_DIR', HERE / 'dist')).resolve()
    assert (extension / 'protocol-worker.js').is_file()
    api = os.environ.get('WALLET_ORIGIN', 'http://127.0.0.1:24971')
    assert api in ('http://127.0.0.1:24971', 'http://127.0.0.1:24972')
    ordinary, wrong = (secrets.token_hex(16) for _ in range(2))
    # The old web prompt accepted 512 characters. Never truncate these in the unified UI.
    protocol = secrets.token_hex(150)
    common, updated = (secrets.token_hex(256) for _ in range(2))
    assert len(protocol) == 300 and len(common) == len(updated) == 512
    old = legacy_inputs(api, ordinary, protocol)
    dual = {k: old[k] for k in ['vault', 'protocolWallet']}
    old_address = old['vault']['address']
    old_identity = old['address']
    # Independently decode both fixture addresses. Only the ordinary and funds
    # outputs can count. Do not derive the expectations from the wallet API.
    alphabet = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
    def digest(address, kind):
        payload = address.split(':')[1][:-8]
        bits = ''.join(format(alphabet.index(c), '05b') for c in payload)
        assert len(bits) == 265 and bits[-1] == '0' and int(bits[:8], 2) == kind
        return format(int(bits[8:-1], 2), '064x')
    script = '76a820' + digest(old_address, 35) + '88bd'
    funds_script = 'aa20' + digest(old_identity, 11) + '87'
    daily = old['protocolWallet']['keys']['account']['keys'][0]
    options = dict(
        headless=True, accept_downloads=True, viewport={'width': 390, 'height': 600},
        args=[
            '--disable-extensions-except=' + str(extension), '--load-extension=' + str(extension),
            '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=http://127.0.0.1:1',
            '--proxy-bypass-list=<-loopback>', '--disable-background-networking',
            '--disable-sync', '--disable-component-update', '--no-first-run',
        ],
    )
    if os.environ.get('CHROME_BIN'):
        options['executable_path'] = os.environ['CHROME_BIN']
    else:
        options['channel'] = 'chromium'

    with tempfile.TemporaryDirectory(prefix='test-wallet-') as home, sync_playwright() as pw:
        ctx = pw.chromium.launch_persistent_context(str(Path(home)/'old'), **options)
        ctx.set_default_timeout(20000)
        unexpected = []
        reads = []

        def offline(route):
            request = route.request
            prefix = api + '/v1/wallet/'
            if request.method != 'GET' or not request.url.startswith(prefix):
                unexpected.append(request.method)
                return route.abort()
            url = urlsplit(request.url)
            address = unquote(url.path.removeprefix('/v1/wallet/'))
            query = parse_qs(url.query, strict_parsing=True, keep_blank_values=True)
            assert set(query) == {'account', 'daily'} and all(len(values)==1 for values in query.values())
            account, key = query['account'][0], query['daily'][0]
            assert re.fullmatch('[0-9a-f]{64}', key)
            assert (account == old_identity) == (key == daily)
            assert address != account
            reads.append((address, account, key))
            chain = dict(lab=True, checkpoint=None, teamAnchor=None)
            if api.endswith(':24972'):
                chain = dict(
                    checkpoint='eb3ff50ffac03f757d5d0d509c9490b299fe24fa843622f079f78607a1b08224',
                    teamAnchor='59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6',
                )
            ordinary_coin = dict(amount=123000000, txid='aa'*32, vout=0, script=script)
            income = dict(amount=77000000, txid='bb'*32, vout=1, script=funds_script)
            held = dict(amount=30000000, txid='cc'*32, vout=0, script=funds_script)
            coins = [ordinary_coin] if address == old_address else []
            if account == old_identity:
                coins.append(income)
            return route.fulfill(json=dict(
                network='xctest2', genesis='514f3100cc9c337459762a37d658d8c646fadc1b9aa57a282ab6372f00f24d9e',
                height=3000, tip='7d'*32, address=address, account=account,
                available=sum(c['amount'] for c in coins), pending=50000000, immature=60000000,
                feePerKb=1000, dust=3829, history=[], utxos=coins, **chain,
                reserved=[held] if account == old_identity else [],
                locked=40000000 if account == old_identity else 0,
            ))

        ctx.route(re.compile(r'^https?://'), offline)
        worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
        root = worker.url.rsplit('/', 1)[0] + '/'
        assert root.startswith('chrome-extension://')
        downloads = []
        # This fixture page belongs to this disposable profile. Never access the default profile.
        fixture = ctx.new_page()
        fixture.goto(root + 'protocol.html')
        page = ctx.new_page()
        page.on('download', lambda _: downloads.append(True))

        def start(storage):
            page.goto('about:blank')
            fixture.evaluate('''async data => {
                await chrome.storage.local.clear()
                await chrome.storage.local.set(data)
            }''', storage)
            page.goto(root + 'index.html')
            page.locator('main form, main .welcome').first.wait_for()

        def current():
            return fixture.evaluate('''() => chrome.storage.local.get(
                ['unifiedWallet', 'vault', 'protocolWallet'])''')

        def field(name):
            return page.locator(f'input[name="{name}"]')

        def click(name):
            page.get_by_role('button', name=name, exact=True).click()

        def pair(value):
            field('pass').fill(value)
            field('repeat').fill(value)
            for name in ('pass', 'repeat'):
                assert field(name).evaluate('el => el.value.length') == len(value)

        def choose(data):
            field('file').set_input_files(dict(
                name='test.json', mimeType='application/json', buffer=json.dumps(data).encode(),
            ))

        def rejection(expected):
            page.get_by_role('alert').wait_for()
            assert current() == expected
            assert not field('pass').input_value()

        def check_layout():
            assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')

        def backup_screen(delay, keep_ordinary=True, keep_protocol=True):
            page.get_by_role('heading', name='保存通用钱包备份').wait_for()
            check_layout()
            snapshot = current()
            wallet = snapshot['unifiedWallet']
            assert wallet['protocol']['keys']['account']['delay'] == delay
            assert (wallet['ordinary']['address'] == old_address) == keep_ordinary
            assert (wallet['protocol']['keys'] == dual['protocolWallet']['keys']) == keep_protocol
            codes = page.locator('main code').all_text_contents()
            assert len(codes) == 2 and codes[0] == wallet['ordinary']['address']
            assert (codes[1] == old_identity) == keep_protocol and codes[0] != codes[1]
            return snapshot

        def download(value):
            field('pass').fill(value)
            with page.expect_download() as event:
                click('下载加密备份')
            saved = json.loads(event.value.path().read_text())
            assert saved == current()['unifiedWallet']
            return saved

        def check_balance(expected):
            page.get_by_text('可用余额', exact=True).wait_for()
            page.locator('.amount strong').filter(has_text=re.compile('^'+re.escape(expected)+'$')).wait_for()
            assert page.locator('.breakdown b').all_text_contents() == (
                ['0', '0', '0.5'] if expected == '1.23' else ['0.3', '0.4', '0.5'])
            assert '普通收发余额' not in page.locator('main').inner_text()
            check_layout()

        def home_screen(expected='2'):
            codes = page.locator('main code').all_text_contents()
            daily_key = current()['unifiedWallet']['protocol']['keys']['account']['keys'][0]
            click('进入钱包')
            check_balance(expected)
            assert reads[-1] == (*codes, daily_key)

        try:
            start(dual)
            assert not field('delay').count() and not field('file').count()
            assert field('oldOrdinary').get_attribute('aria-label') == '旧版普通收款的钱包密码'
            assert field('oldProtocol').get_attribute('aria-label') == '旧版网页身份的钱包密码'
            assert field('oldProtocol').get_attribute('maxlength') == '512'
            check_layout()
            if os.getenv('WALLET_QA_IMAGES'):
                page.screenshot(path=Path(os.environ['WALLET_QA_IMAGES'])/'03-migration.png',full_page=True)
            for first, second in [(wrong, protocol), (ordinary, wrong), (ordinary, protocol)]:
                field('oldOrdinary').fill(first)
                field('oldProtocol').fill(second)
                assert field('oldProtocol').evaluate('el => el.value.length') == len(second)
                pair(common)
                click('确认升级')
                if wrong in (first, second):
                    rejection(dual)
            migrated = backup_screen(2160)
            assert not downloads
            for name in dual:
                assert migrated[name] == dual[name]
            field('pass').fill(wrong)
            click('下载加密备份')
            rejection(migrated)
            assert not downloads
            first_backup = download(common)
            home_screen()
            with ctx.expect_page() as event:
                click('网页授权')
            manager = event.value
            manager.wait_for_url(root + 'protocol.html')
            manager.get_by_text(old_identity, exact=True).wait_for()
            manager.close()
            page.get_by_text('资产明细', exact=True).click()
            details = page.locator('.funds').inner_text()
            assert '0.6 测试币' in details and 'cc'*32 in details
            click('隐藏或显示余额')
            assert page.locator('.amount strong').inner_text() == '••••'
            assert page.locator('.breakdown b').all_text_contents() == ['••••'] * 3
            assert 'cc'*32 not in page.locator('.funds').inner_text()
            click('隐藏或显示余额')
            click('转回这笔备款')
            page.get_by_text('原备款金额', exact=True).wait_for()
            assert field('approval').is_visible() and 'cc'*32 in page.locator('main').inner_text()
            assert old_address in page.locator('main').inner_text()
            assert '0.29995038' in page.locator('.big').inner_text()
            click('取消转账')
            check_balance('2')
            assert current()==migrated and not unexpected
            click('转账')
            page.locator('textarea').fill(old_identity)
            page.locator('input[inputmode=decimal]').fill('0.25')
            click('核对转账')
            page.get_by_role('alert').wait_for()
            assert not page.get_by_role('button', name='确认签名并发送').count()
            page.locator('textarea').fill(old['destination'])
            click('核对转账')
            page.get_by_role('button', name='确认签名并发送').wait_for()
            review = page.locator('main').inner_text()
            assert old['destination'] in review and '手续费' in review and '总支出' in review
            assert '确认登录' not in review and '登录身份验证' not in review
            assert not field('approval').count()
            click('取消转账')
            page.locator('textarea').fill(old['destination'])
            page.locator('input[inputmode=decimal]').fill('1.8')
            click('核对转账')
            field('approval').wait_for()
            assert '普通收款和协议账户' in page.locator('main').inner_text()
            field('approval').fill(wrong)
            click('确认签名并发送')
            page.get_by_role('alert').wait_for()
            assert not field('approval').count() and current()==migrated and not unexpected
            click('核对转账')
            field('approval').wait_for()
            assert not field('approval').input_value()
            # A lock from another window invalidates this unsigned transfer review.
            fixture.evaluate('() => chrome.storage.local.set({lockedAt:Date.now()})')
            page.get_by_role('button', name='解锁', exact=True).wait_for()
            assert not page.locator('textarea').count() and old['destination'] not in page.locator('main').inner_text()
            field('pass').fill(common)
            click('解锁')
            check_balance('2')
            assert not unexpected
            print('PASS available balance excludes held, locked, pending and immature coins; release cancellation, ordinary and mixed review, wrong password, discard on lock', flush=True)
            click('设置')
            click('修改钱包密码')
            for previous in (wrong, common):
                field('old').fill(previous)
                pair(updated)
                click('保存新钱包密码')
                if previous == wrong:
                    rejection(migrated)
            changed = backup_screen(2160)
            assert len(downloads) == 1
            new_backup = download(updated)
            assert new_backup != first_backup
            assert new_backup['protocol']['keys'] == first_backup['protocol']['keys']
            home_screen()
            click('设置')
            click('锁定钱包')
            field('pass').fill(common)
            click('解锁')
            rejection(changed)
            field('pass').fill(updated)
            click('解锁')
            check_balance('2')
            print('PASS dual migration, 300/512-char credentials, manual export, authorization link, password rotation, lock', flush=True)

            for i,(saved,obsolete,valid) in enumerate([(new_backup,common,updated),(first_backup,updated,common)]):
                ctx.close()
                ctx=pw.chromium.launch_persistent_context(str(Path(home)/f'restored-{i}'), **options)
                ctx.set_default_timeout(20000)
                ctx.route(re.compile(r'^https?://'), offline)
                sw=ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
                assert sw.url.rsplit('/',1)[0]+'/'==root
                fixture=ctx.new_page()
                fixture.goto(root+'protocol.html')
                page=ctx.new_page()
                page.on('download',lambda _:downloads.append(True))
                assert current()=={}
                page.goto(root+'index.html')
                click('恢复钱包')
                choose(saved)
                field('pass').fill(obsolete)
                click('恢复钱包')
                rejection({})
                field('pass').fill(valid)
                click('恢复钱包')
                assert backup_screen(2160) == {'unifiedWallet': saved}
                home_screen()
            assert len(downloads) == 2
            print('PASS two fresh Chromium profiles each restore only with the corresponding backup password', flush=True)

            for from_file in (False, True):
                start({} if from_file else {'vault': old['vault']})
                if from_file:
                    click('恢复钱包')
                    choose(old['vault'])
                field('ack').wait_for()
                assert not field('ack').is_checked()
                assert not field('delay').is_visible() and field('delay').input_value() == '1440'
                field('ack').check()
                field('oldOrdinary').fill(ordinary)
                pair(common)
                click('恢复并升级' if from_file else '确认升级')
                backup_screen(1440, keep_protocol=False)
                home_screen('1.23')
            print('PASS ordinary profile and ordinary backup restored with explicit new protocol identity', flush=True)

            for mode in ('import', 'new'):
                start({'protocolWallet': old['protocolWallet']})
                assert not field('pass').count()
                page.locator(f'input[name=ordinaryMode][value={mode}]').check()
                if mode == 'import':
                    choose(old['vault'])
                    field('oldOrdinary').fill(ordinary)
                else:
                    field('ack').check()
                field('oldProtocol').fill(protocol)
                pair(common)
                click('确认升级')
                backup_screen(2160, keep_ordinary=(mode == 'import'))
                home_screen('2' if mode == 'import' else '0.77')
                if mode == 'new':
                    click('转账')
                    page.locator('textarea').fill(old['destination'])
                    page.locator('input[inputmode=decimal]').fill('0.5')
                    click('核对转账')
                    field('approval').wait_for()
                    assert page.get_by_text('协议账户', exact=True).is_visible()
                    click('取消转账')
                    assert not unexpected
            print('PASS protocol profile can import ordinary backup or explicitly create an ordinary address', flush=True)

            start({})
            click('创建钱包')
            assert not field('delay').is_visible()
            assert '约 2 天' in page.locator('.period').inner_text()
            if os.getenv('WALLET_QA_IMAGES'):
                page.screenshot(path=Path(os.environ['WALLET_QA_IMAGES'])/'04-home-create.png',full_page=True)
            page.get_by_text('高级设置', exact=True).click()
            assert field('delay').input_value() == '1440'
            for delay in ['719', '5041', '1440.5']:
                field('delay').fill(delay)
                assert not field('delay').evaluate('el => el.validity.valid')
            field('delay').fill('720')
            pair(common)
            click('创建并加密')
            backup_screen(720, keep_ordinary=False, keep_protocol=False)
            assert not unexpected and len(downloads) == 2 and all(row[0]!=old_identity for row in reads)
            print('PASS collapsed recovery settings, input range, no automatic downloads, no HTTP writes')
        finally:
            ctx.close()


if __name__ == '__main__':
    test_unified_main()
