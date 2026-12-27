"""Run after building the example.org variant. All HTTP calls are fixtures.
A temporary Chrome profile exercises the public module and the compiled extension.
"""
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import secrets
import tempfile
from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA44PublicKey
from playwright.sync_api import expect, sync_playwright
from merged_browser import DIST, EXT, SITE, create
from team_balance_funding import Team, DID, ORDER, ORDINARY, send, verify
from web_proof import CONTEXT, check_message

ROOT = DIST.parents[1]
VARIANT = ROOT / '.stage/community-wallet/market.example.org/dist-unified'
ORIGIN = 'https://market.example.org'
CLIENT = ROOT / 'wallet/integration/client.mjs'


class Community(Team):
    def respond(self, route):
        req = route.request
        if req.url == ORIGIN + '/':
            assert req.method == 'GET'
            return route.fulfill(content_type='text/html', body="""
              <link rel="icon" href="data:,">
              <button>Connect</button>
              <script type="module">
                import {createTeamWallet} from './client.mjs'
                const w = window.wallet = createTeamWallet()
                document.querySelector('button').onclick = () => { window.result = w.connect() }
              </script>""")
        if req.url == ORIGIN + '/client.mjs':
            assert req.method == 'GET'
            return route.fulfill(content_type='application/javascript', body=CLIENT.read_text())
        return super().respond(route)


def run(ctx, net):
    worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
    manifest = json.loads((VARIANT/'manifest.json').read_bytes())
    original = json.loads((DIST/'manifest.json').read_bytes())
    assert worker.url == EXT + manifest['background']['service_worker']
    assert manifest['background'] != original['background']
    for key in ['key', 'host_permissions', 'permissions', 'content_security_policy']:
        assert manifest[key] == original[key]
    assert manifest['externally_connectable']['matches'] == [SITE + '/*', ORIGIN + '/*']
    net.worker = worker
    home = ctx.new_page()
    create(home, net)
    home.goto(EXT + 'protocol.html')
    page = ctx.new_page()
    page.goto(ORIGIN + '/')

    def confirm(start, caption):
        page.bring_to_front()
        with ctx.expect_page() as event:
            start()
        popup = event.value
        expect(popup.locator('#origin')).to_have_text(ORIGIN, timeout=18000)
        expect(popup.locator('#approve')).to_have_text(caption, timeout=18000)
        popup.locator('#password').fill(net.password)
        popup.locator('#approve').click()
        reply = page.evaluate('window.result')
        net.clean()
        return reply

    identity = confirm(page.locator('button').click, '允许连接')
    assert identity['did'] == DID and identity['address'] == net.protocol and identity['walletOrderFunding']
    assert page.evaluate('wallet.balance().catch(e => e.code)') == 'DENIED'
    digest = secrets.token_bytes(32)
    proof = confirm(lambda: page.evaluate('d => { window.result = wallet.signLogin(d) }',digest.hex()), '确认登录')
    net.daily_pub = bytes.fromhex(identity['publicKey'])
    sig = bytes.fromhex(proof['signature'])
    message = sha256(b'xchain-web/1\0' + ORIGIN.encode('ascii') + b'\0session\0' + digest).digest()
    MLDSA44PublicKey.from_public_bytes(net.daily_pub[1:]).verify(sig, message, CONTEXT)
    assert not check_message(net.daily_pub, digest, sig, 'session', SITE.encode('ascii'))
    net.funds(10_000_000_000, 0)
    net.feed_worker()
    assert page.evaluate('wallet.balance().then(s => s.available)') == 10_000_000_000
    assert worker.evaluate('self.mockReads === 1 && !self.mockRejected')
    other = ctx.new_page()
    other.goto(SITE + '/')
    send(other, 'walletBalance', {}, 'DENIED')
    print('PASS HTTPS client, domain-bound login, balance and independent site permissions')
    result = confirm(lambda: page.evaluate(
        'q => { window.result = wallet.fundOrder(q.amount, q.termsHash) }', ORDER), '确认备款')
    verify(net, ORDER, result, [ORDINARY])
    worker.evaluate("""async origin => {
        const key = 'xchain.auth.' + origin
        const grant = (await chrome.storage.local.get(key))[key]
        if (!(grant.balanceUntil > Date.now() && grant.balanceUntil <= Date.now() + 3600000)) throw Error()
        await chrome.storage.local.set({[key]: {...grant,balanceUntil:Date.now()-1}})
    }""", ORIGIN)
    assert page.evaluate('wallet.balance().catch(e => e.code)') == 'DENIED'
    print('PASS custom site ordinary balance funding, SDK checks, expiry and no broadcast')


if __name__ == '__main__':
    assert __debug__ and VARIANT.is_dir() and Path(os.environ['CHROME_BIN']).name == 'Google Chrome for Testing'
    with tempfile.TemporaryDirectory(prefix='community-wallet-') as tmp, sync_playwright() as pw:
        ctx = pw.chromium.launch_persistent_context(
            tmp, executable_path=os.environ['CHROME_BIN'], headless=True,
            args=['--disable-extensions-except=' + str(VARIANT), '--load-extension=' + str(VARIANT),
                  '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=http://127.0.0.1:1',
                  '--proxy-bypass-list=<-loopback>', '--disable-background-networking',
                  '--disable-sync', '--disable-component-update', '--no-first-run', '--disable-quic'])
        net = Community()
        try:
            ctx.route(re.compile(r'^https?://'), net.intercept)
            run(ctx, net)
        finally:
            ctx.close()
            net.clean()
