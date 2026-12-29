"""Offline Chrome smoke test for the --seed https://market.example.org build.
A fresh profile, synthetic team chain, blocked network and no transaction broadcast.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import tempfile
from unittest.mock import patch
from playwright.sync_api import expect, sync_playwright
import merged_browser as browser
import team_balance_funding as funding
from registration_popup import request, answer
from web_proof import approved, check_message

SITE = 'https://market.example.org'
API = SITE + '/api/extension/v1/'
BUILD = Path(os.environ.get('WEB3AI_WALLET_OUTPUT',browser.DIST.parents[1] / '.stage')) / 'seed-wallet/market.example.org'
DIST = BUILD / 'dist-unified'


class Seed(funding.Team):
    def respond(self, route):
        req = route.request
        if req.url.startswith(API):
            headers = req.all_headers()
            assert not {'authorization', 'cookie'}.intersection(headers)
            assert headers.get('origin') in (None, browser.EXT[:-1])
            assert headers.get('sec-fetch-site') in (None, 'none', 'cross-site')
            if req.method == 'POST':
                assert headers.get('origin') == browser.EXT[:-1]
        return super().respond(route)


def check_connection(ctx, net):
    home = ctx.new_page()
    browser.create(home, net)
    expect(home.locator('main')).to_contain_text(SITE)
    browser.reject_network(home, net, 'remote', dict(teamAnchor='ae' * 32))
    home.goto(browser.EXT + 'protocol.html')
    site = ctx.new_page()
    site.goto(browser.DENIED_SITE + '/')
    assert site.evaluate('() => !window.chrome?.runtime?.sendMessage')
    site.goto(SITE + '/')
    # Denial, including retry with the same id, must expose no public wallet material.
    uid, popup = request(ctx, site, {})
    expect(popup.locator('#origin')).to_have_text(SITE)
    expect(popup.locator('#rows')).to_contain_text(net.protocol)
    popup.locator('#reject').click()
    answer(site, uid, 'DENIED')
    reply = site.evaluate("""([id, uid]) => chrome.runtime.sendMessage(id,
        {v:1,id:uid,action:'connect',params:{},network:'xctest2'})""", [browser.EXT_ID, uid])
    assert not reply['ok'] and reply['error']['code'] == 'REPLAY'
    assert set(net.events) == {'remote'}
    print('PASS denied old site, checkpoint mismatch, rejection before disclosure and replay', flush=True)

    uid, popup = request(ctx, site, {})
    snapshot = funding.approve(site, net, uid, popup)
    assert snapshot['did'] == funding.DID and net.events[-2:] == ['status', 'identity']
    funding.send(site, 'walletBalance', {}, 'DENIED')
    digest = secrets.token_bytes(32)
    uid, popup = request(ctx, site, dict(purpose='session', digest=digest.hex()), 'signMessage')
    result = funding.approve(site, net, uid, popup)
    net.daily_pub = bytes.fromhex(snapshot['publicKey'])
    args = net.daily_pub, digest, bytes.fromhex(result['signature']), 'session'
    with patch.dict(os.environ, WEB3AI_PUBLIC_ORIGIN=SITE):
        assert check_message(*args, SITE.encode())
        assert not check_message(*args[:3], 'order', SITE.encode())
        assert not check_message(*args, browser.DENIED_SITE.encode())
        assert approved(net.daily_pub, digest, b'WEB1\x02' + args[2], 'session')
        assert not approved(net.daily_pub, digest, b'WEB1\x01' + args[2], 'session')
    with patch.dict(os.environ, WEB3AI_PUBLIC_ORIGIN='https://other.example.org'):
        assert not check_message(*args, b'https://other.example.org')
    print('PASS login signature bound to deployment, format and purpose', flush=True)

    funding.send(site, 'walletBalance', {'address':net.ordinary}, 'INVALID')
    funding.send(site, 'fundOrder', {**funding.ORDER, 'to':net.ordinary}, 'INVALID')
    for amount in (0, 349_999, 350_001):
        net.funds(amount, 0)
        funding.send(site, 'fundOrder', funding.ORDER, 'BALANCE')
    print('PASS caller-supplied fields, zero funds, fee shortfall and dust rejected', flush=True)
    net.funds(10_000_000_000, 0)
    funding.balance(site, net, 10_000_000_000)
    uid, popup = funding.preview(ctx, site, net, funding.ORDER, '普通收款')
    net.funds(10_000_000_000, 0, ('da' * 32, 0))
    funding.approve(site, net, uid, popup, 'MISMATCH')
    net.funds(10_000_000_000, 0)
    signed = funding.approve(site, net, *funding.preview(ctx, site, net, funding.ORDER, '普通收款'))
    funding.verify(net, funding.ORDER, signed, [funding.ORDINARY])
    funding.balance(site, net, 0)
    funding.send(site, 'fundOrder', funding.SECOND, 'BALANCE')
    home.reload()
    home.locator('[data-revoke]').click()
    expect(home.locator('[data-revoke]')).to_have_count(0)
    funding.send(site, 'walletBalance', {}, 'DENIED')
    funding.send(site, 'fundOrder', funding.ORDER, 'DENIED')
    print('PASS changed inputs rejected, SDK funding verification, pending hold, revocation, no broadcast', flush=True)


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('Assertions required')
    meta = json.loads((BUILD/'release.json').read_text())
    assert meta['origin'] == SITE and meta['id'] == browser.EXT_ID
    assert meta['sha256'] == hashlib.sha256((BUILD/meta['file']).read_bytes()).hexdigest()
    manifest = json.loads((DIST/'manifest.json').read_text())
    assert manifest['externally_connectable']['matches'] == [SITE + '/*']
    assert manifest['host_permissions'] == [SITE + '/*', 'https://wallet.xchain-team.workers.dev/*', 'http://127.0.0.1:24972/*']
    chrome = Path(os.environ['CHROME_BIN'])
    assert chrome.is_absolute() and chrome.name == 'Google Chrome for Testing'
    args = dict(SITE=SITE, COMMUNITY=API, DENIED_SITE=browser.SITE)
    with patch.multiple(browser, **args), patch.multiple(funding, **args), \
            tempfile.TemporaryDirectory(prefix='seed-test-') as tmp, sync_playwright() as pw:
        ctx = pw.chromium.launch_persistent_context(
            tmp, executable_path=str(chrome), headless=True,
            args=['--disable-extensions-except=' + str(DIST), '--load-extension=' + str(DIST),
                  '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=http://127.0.0.1:1',
                  '--proxy-bypass-list=<-loopback>', '--disable-background-networking',
                  '--disable-sync', '--disable-component-update', '--no-first-run', '--disable-quic'])
        fixture = Seed()
        try:
            ctx.route(re.compile(r'^https?://'), fixture.intercept)
            fixture.worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
            assert fixture.worker.url == browser.EXT + manifest['background']['service_worker']
            check_connection(ctx, fixture)
        finally:
            ctx.close()
            fixture.clean()
