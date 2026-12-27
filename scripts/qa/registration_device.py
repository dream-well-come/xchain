"""Create one empty, offline Chrome for Testing wallet for DID upgrade testing.

Never reuse an existing profile. No page authorization, real requests or payments.
"""
import json
import os
from pathlib import Path
import re
import secrets
import sys
import traceback
from urllib.parse import unquote

from playwright.sync_api import expect, sync_playwright

from merged_browser import DIST, EXT, REMOTE, STATUS, Offline, create, digest


class EmptyWallet(Offline):
    def respond(self, route):
        req = route.request
        prefix = REMOTE + 'wallet/'
        assert req.method == 'GET' and req.url.startswith(prefix)
        assert req.post_data_buffer is None and not req.redirected_from
        address = unquote(req.url[len(prefix):])
        digest(address, 35)
        assert self.ordinary in (None, address)
        self.ordinary = address
        self.events.append('remote')
        route.fulfill(json=dict(**STATUS, address=address, available=0, pending=0,
                               immature=0, history=[], utxos=[]), headers={'Cache-Control':'no-store'})


def save(path, data):
    with path.open('x', encoding='utf-8') as stream:
        assert os.fstat(stream.fileno()).st_mode & 0o777 == 0o600
        json.dump(data, stream)


def main():
    if not __debug__ or sys.argv[1:] != ['--prepare-device']:
        raise SystemExit('Use --prepare-device with assertions enabled')
    os.umask(0o077)
    for name in ('DEBUG', 'PWDEBUG', 'SSLKEYLOGFILE'):
        os.environ.pop(name, None)
    home = Path(os.environ['WEB3AI_LITE_HOME'])
    assert home.is_absolute() and home.resolve() == home and home.is_dir()
    assert home.stat().st_uid == os.getuid() and not home.stat().st_mode & 0o077
    chrome = Path(os.environ['CHROME_BIN'])
    assert chrome.is_file() and chrome.is_absolute() and chrome.name == 'Google Chrome for Testing'
    manifest = json.loads((DIST / 'manifest.json').read_text())
    worker = 'protocol-unified-22.js'
    assert manifest['version'] in ('2.2.0','2.2.1') and manifest['background']['service_worker'] == worker
    assert manifest['key'] == json.loads((DIST.parent / 'dist-team/manifest.json').read_text())['key']
    root = home / 'qa-did-221'
    profile = root / 'qa-seller'
    root.mkdir(mode=0o700, exist_ok=False)
    profile.mkdir(mode=0o700, exist_ok=False)
    net = EmptyWallet(secrets.token_hex(32))
    save(root / 'qa-passwords.json', {'seller':net.password})
    with sync_playwright() as pw:
        ctx = pw.chromium.launch_persistent_context(
            str(profile), executable_path=str(chrome), headless=True, accept_downloads=False,
            viewport={'width':390, 'height':600},
            args=['--load-extension=' + str(DIST), '--disable-extensions-except=' + str(DIST),
                  '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=http://127.0.0.1:1',
                  '--proxy-bypass-list=<-loopback>', '--disable-background-networking',
                  '--disable-sync', '--disable-component-update', '--no-first-run', '--disable-quic'])
        try:
            ctx.route(re.compile(r'^https?://'), net.intercept)
            ctx.set_default_timeout(35000)
            sw = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
            assert sw.url == EXT + worker
            page = ctx.new_page()
            create(page, net)
            expect(page.locator('.amount strong')).to_have_text('0')
            public = page.evaluate("""async () => {
                const {unifiedWallet: wallet} = await chrome.storage.local.get('unifiedWallet')
                const {account, publicKey, refundPublicKey} = wallet.protocol.keys
                return {account, publicKey, refundPublicKey}
            }""")
            assert public['account']['keys'][0] == net.daily
            assert public['publicKey'] and public['refundPublicKey']
            assert public['publicKey'] != public['refundPublicKey']
        finally:
            ctx.close()
        net.clean()
        assert set(net.events) == {'remote'}
    save(root / 'devices.json', {'seller':dict(public, address=net.protocol, network='xctest2')})
    save(root / 'device.json', {'ordinary':net.ordinary})
    print('PASS isolated empty QA wallet created once, mocked GET only')


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        lines = [f.lineno for f in traceback.extract_tb(exc.__traceback__) if f.filename == __file__]
        sys.exit(f'STOP {type(exc).__name__} {lines}')
