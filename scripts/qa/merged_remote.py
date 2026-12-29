"""Read-only 2.2 smoke test. Requires CHROME_BIN pointing to Chrome for Testing.

Chromium has no direct network access. Only two extension-origin GET requests
can be forwarded over verified TLS. Duplicate UI refreshes use the same response.
Do not run with tracing or a persistent browser profile.
"""
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
import traceback
from urllib.parse import quote

from playwright.sync_api import expect, sync_playwright

from merged_browser import DIST, EXT, REMOTE, STATUS, button, check_manifest, digest


HOST = 'wallet.xchain-team.workers.dev'
WORKER = 'protocol-unified-2.2.7.js'
INDEX = EXT + 'index.html'


def verify_chain(data):
    assert isinstance(data, dict)
    assert all(data.get(k) == STATUS[k] for k in ('network', 'genesis', 'checkpoint', 'teamAnchor'))
    assert data.get('lab', False) is False
    assert type(data['height']) is int and data['height'] >= 2073
    assert re.fullmatch('[a-f0-9]{64}', data['tip']) and int(data['tip'], 16)
    assert data['height'] > 2073 or data['tip'] == STATUS['teamAnchor']
    assert all(type(data[k]) is int and data[k] >= 0 for k in ('feePerKb', 'dust'))


class ReadOnly:
    def __init__(self):
        self.page = None
        self.ordinary = None
        self.calls = []
        self.receipts = {}
        self.failure = None

    def forward(self, kind, path):
        # No automatic redirects, cookies, retries or browser-provided headers.
        # Reserve the request slot even on a timeout or a non-200 response.
        assert self.calls == ([] if kind == 'status' else ['status'])
        self.calls.append(kind)
        # Use the system TLS trust store. Keep the temporary address off argv and logs.
        assert path == '/v1/status' or re.fullmatch(r'/v1/wallet/xctesttwo%3A[a-z0-9]{61}', path)
        metadata = r'\n%{http_code} %{content_type}'
        result = subprocess.run([
            '/usr/bin/curl', '-q', '--proto', '=https', '-s', '--connect-timeout', '5',
            '--max-time', '12', '--max-filesize', '65536', '-H', 'Accept: application/json',
            '-H', 'Cache-Control: no-store', '-H', 'Origin: ' + EXT.rstrip('/'),
            '--write-out', metadata, '--config', '-'],
            input=('url = "https://' + HOST + path + '"\n').encode('ascii'),
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=14)
        if result.returncode:
            print('HTTPS error', kind, result.returncode, flush=True)
            raise ConnectionError('Official read failed')
        body, _, meta = result.stdout.rpartition(b'\n')
        status, _, content_type = meta.partition(b' ')
        if status != b'200':
            print('HTTP error', kind, int(status), flush=True)
            raise ConnectionError('Non-success response')
        assert content_type.partition(b';')[0] == b'application/json' and len(body) <= 65536
        data = json.loads(body)
        verify_chain(data)
        if kind == 'balance':
            assert data['address'] == self.ordinary and 'account' not in data and 'daily' not in data
            assert all(type(data[k]) is int and data[k] == 0 for k in ('available', 'pending', 'immature'))
            assert data['history'] == data['utxos'] == []
            status = self.receipts['status']
            assert data['height'] >= status['height']
            assert data['height'] != status['height'] or data['tip'] == status['tip']
        self.receipts[kind] = data

    def respond(self, route):
        request = route.request
        assert self.failure is None and self.page is not None
        assert request.method == 'GET' and request.resource_type == 'fetch'
        assert request.frame == self.page.main_frame and request.frame.url == INDEX
        assert request.post_data_buffer is None and request.redirected_from is None
        headers = request.all_headers()
        assert not {'authorization', 'cookie', 'x-web3ai-wallet', 'proxy-authorization'} & headers.keys()
        assert headers.get('origin') in (None, EXT.rstrip('/'))
        if request.url == REMOTE + 'status':
            assert not self.calls
            kind, path = 'status', '/v1/status'
        else:
            assert 'status' in self.receipts and request.url.startswith(REMOTE + 'wallet/')
            if self.ordinary is None:
                # Only the newly generated public P2PQH address may leave the machine.
                address = self.page.evaluate("""async () => {
                    const {unifiedWallet, teamRoute} = await chrome.storage.local.get(
                        ['unifiedWallet', 'teamRoute']);
                    return teamRoute === 'remote' ? unifiedWallet.ordinary.address : null;
                }""")
                digest(address, 35)
                self.ordinary = address
            path = '/v1/wallet/' + quote(self.ordinary, safe='')
            assert request.url == 'https://' + HOST + path
            kind = 'balance'
        if kind not in self.receipts:
            self.forward(kind, path)
        return route.fulfill(json=self.receipts[kind], headers={'Cache-Control': 'no-store'})

    def intercept(self, route):
        try:
            return self.respond(route)
        except Exception as exc:
            if self.failure is None:
                self.failure = (type(exc).__name__, traceback.extract_tb(exc.__traceback__)[-1].lineno)
            route.abort()

    def check(self):
        if self.failure is not None:
            print('STOP intercepted request', self.failure, flush=True)
            raise AssertionError('Network policy or chain check failed')


def verify(ctx, gate):
    ctx.route(re.compile(r'^https?://'), gate.intercept)
    ctx.set_default_timeout(30000)
    worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
    assert worker.url == EXT + WORKER
    page = gate.page = ctx.new_page()
    page.goto(INDEX)
    button(page, '创建钱包').wait_for()
    assert page.evaluate("""async () => {
        const keys = ['unifiedWallet', 'protocolWallet', 'vault', 'teamRoute', 'sending'];
        return Object.keys(await chrome.storage.local.get(keys)).length === 0;
    }""")
    ok = page.evaluate("""async url => {
        const r = await fetch(url, {credentials:'omit', redirect:'error', cache:'no-store'});
        return r.ok && (await r.json()).network === 'xctest2';
    }""", REMOTE + 'status')
    assert ok and gate.calls == ['status'] and 'status' in gate.receipts
    print('PASS verified official xctest2 status, height', gate.receipts['status']['height'], flush=True)
    button(page, '创建钱包').click()
    password = secrets.token_hex(24)
    for name in ('pass', 'repeat'):
        page.locator('input[name="' + name + '"]').fill(password)
    button(page, '创建并加密').click()
    page.get_by_role('heading', name='保存通用钱包备份').wait_for()
    ordinary, protocol = page.locator('main code').all_text_contents()
    digest(ordinary, 35)
    digest(protocol, 11)
    assert ordinary != protocol
    # The backup screen already starts a refresh. Wait for that request,
    # if in progress, before opening home and verifying the same snapshot.
    button(page, '进入钱包').click()
    expect(page.locator('#wallet-route')).to_have_value('remote')
    expect(page.locator('.amount strong')).to_have_text('0', timeout=18000)
    expect(page.locator('.breakdown b')).to_have_text(['—', '—', '0'])
    expect(button(page, '转账')).to_be_disabled()
    assert gate.calls == ['status', 'balance'] and gate.ordinary == ordinary
    assert 'balance' in gate.receipts and page.url == INDEX
    assert page.evaluate("""async () => !Object.keys(await chrome.storage.local.get(null))
        .some(k => k.startsWith('xchain.auth.') || k === 'sending')""")


def main():
    if not __debug__:
        raise RuntimeError('Assertions required')
    for name in ('DEBUG', 'PWDEBUG', 'SSLKEYLOGFILE'):
        os.environ.pop(name, None)
    os.umask(0o077)
    check_manifest()
    manifest = json.loads((DIST / 'manifest.json').read_text())
    assert manifest['background']['service_worker'] == WORKER
    assert REMOTE == 'https://' + HOST + '/v1/'
    chrome = Path(os.environ['CHROME_BIN'])
    assert chrome.is_absolute() and chrome.is_file() and chrome.name == 'Google Chrome for Testing'
    gate = ReadOnly()
    with tempfile.TemporaryDirectory(prefix='wallet-readonly-') as temp, sync_playwright() as pw:
        profile = Path(temp) / 'fresh'
        assert not profile.exists()
        ctx = pw.chromium.launch_persistent_context(
            str(profile), executable_path=str(chrome), headless=True, accept_downloads=False,
            viewport={'width': 390, 'height': 600},
            args=['--load-extension=' + str(DIST), '--disable-extensions-except=' + str(DIST),
                  '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=http://127.0.0.1:1',
                  '--proxy-bypass-list=<-loopback>', '--disable-background-networking',
                  '--disable-sync', '--disable-component-update', '--no-first-run', '--disable-quic'])
        try:
            verify(ctx, gate)
        finally:
            ctx.close()
            gate.check()
    print('PASS temporary ordinary wallet, zero balance, two official HTTPS GETs, height',
          gate.receipts['balance']['height'], flush=True)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        # URLs, credentials, Playwright arguments and response bodies are private.
        frames = [f for f in traceback.extract_tb(exc.__traceback__) if f.filename == __file__]
        print('FAIL', type(exc).__name__, [(f.name, f.lineno) for f in frames], flush=True)
        sys.exit(1)
