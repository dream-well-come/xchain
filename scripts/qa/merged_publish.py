"""Off-chain publish/withdraw test for the dedicated, already registered QA seller.

--team-publish uses the original seller, --fresh-publish uses the newly
registered separate qa-did-221 seller. --fresh-file uses the latter with a synthetic CSV.
Only the exact synthetic listing created by this run can be withdrawn. The
temporary link or file contents never leave the browser. Signed listing history and the test
asset stay in the local QA market. No registration, orders or payments.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import sys
import traceback

from playwright.sync_api import expect, sync_playwright

import lite_team_trade as qa


class Trial:
    def __init__(self, seller):
        self.seller = seller
        self.did = qa.record['sellerRegistration']
        suffix = secrets.token_hex(16)
        self.title = '插件发布撤销自测 ' + suffix[:12]
        self.summary = '仅用于本机检查登录、发布与撤销，示例链接，请勿购买。'
        self.url = 'https://' + qa.PRIVATE + '/' + suffix
        self.fingerprint = 'link-v1:' + hashlib.sha256(
            b'DataSovereign/link-v1\0' + self.url.encode()).hexdigest()
        self.local = sys.argv[1]=='--fresh-file'
        self.delivery = 'key' if self.local else 'link'
        self.file = ('id,source\n1,' + suffix + '\n').encode()
        if self.local:
            self.fingerprint = 'sha256:' + hashlib.sha256(self.file).hexdigest()
            self.summary = self.summary.replace('示例链接','示例文件')
        self.listing_id = None
        self.events = []
        self.phase = 'guest'
        seller.ctx.route(re.compile(r'^https?://'), self.restrict)

    def restrict(self, route):
        try:
            request = route.request
            assert request.url.startswith(qa.SITE + '/') and request.redirected_from is None
            path = request.url[len(qa.SITE):]
            payload = request.url.encode() + (request.post_data_buffer or b'')
            assert not any(p in payload for p in (self.seller.secret.encode(), qa.PRIVATE.encode(),
                                                  self.file, b'privateKey', b'seedPhrase'))
            if request.method != 'GET':
                assert request.method == 'POST'
                self.allow(path, request.post_data_json)
        except Exception:
            self.seller.errors.append('unexpected request')
            return route.abort()
        return route.continue_()

    def allow(self, path, data):
        if path == '/api/extension/v1/protocol/check':
            assert data['action'] == 'connect' and data['params'] == {}
        elif path == '/api/plugin/connect':
            assert self.phase == 'guest' and data['snapshot']['did'] == self.did
            assert data['snapshot']['status'] == 'active'
        elif path == '/api/plugin/authorize':
            assert self.phase == 'guest' and set(data['result']) == {'signature', 'publicKey'}
        elif path == '/api/plugin/logout':
            assert data == {}
        elif path == '/api/presence':
            assert data['actor'] == self.did
        else:
            assert path == '/api/community' and data['actor'] == self.did
            assert 'importTxId' not in data and not data.get('sample')
            kind = data['type']
            if self.phase == 'publish':
                assert kind in ('asset', 'list')
                assert data['fingerprint'] == self.fingerprint and data['title'] == self.title
                assert data['summary'] == self.summary
                if kind == 'list':
                    assert data['delivery'] == self.delivery and int(data['price']) == 100_000
            else:
                assert self.phase == 'withdraw' and kind == 'withdraw'
                assert self.listing_id and data['listingId'] == self.listing_id
            if '_approval' in data:
                assert set(data['_approval']['result']) == {'signature','publicKey'}
            self.events.append((kind, '_approval' in data))

    def guest_login(self):
        user = self.seller
        guest = user.state()
        assert guest['did'] == 'visitor' and guest['chain']['guest'] and guest['chain']['offchainListings']
        user.button('发布数据').click()
        form = user.page.locator('dialog[open] form[data-type=list]')
        expect(form).to_contain_text('不收取挂单费用')
        if self.local:
            form.locator('[data-source-file]').set_input_files(
                dict(name='qa-registration.csv', mimeType='text/csv', buffer=self.file))
        else:
            qa.click(form, '开放链接')
            form.locator('[data-source-url]').fill(self.url)
        expect(form.locator('[data-source-hash]')).to_contain_text(self.fingerprint)
        form.locator('[name=title]').fill(self.title)
        form.locator('[name=summary]').fill(self.summary)
        form.locator('[name=price]').fill('0.001')
        qa.click(form, '确认发布')
        user.page.locator('[data-connect-now]').click()
        user.prompt('登录身份验证')
        user.page.locator('[data-plugin-panel]').wait_for(state='hidden')
        expect(form.locator('.wallet-identity')).to_contain_text(self.did[:10])
        expect(form.locator('.error')).to_contain_text('再次确认提交')
        expect(form.locator('[name=title]')).to_have_value(self.title)
        expect(form.locator('[name=summary]')).to_have_value(self.summary)
        expect(form.locator('[name=fingerprint]')).to_have_value(self.fingerprint)
        if self.local:
            assert form.evaluate('async f => await f.draft.file.text()') == self.file.decode()
        else:
            expect(form.locator('[data-source-url]')).to_have_value(self.url)
        expect(form.locator('[name=delivery]')).to_have_value(self.delivery)
        expect(form.locator('[name=price]')).to_have_value('0.001')
        before = user.state()
        assert before['did'] == user.did == self.did and not before['chain']['guest']
        assert before['chain']['offchainListings'] and not self.events
        assert all(l['fingerprint'] != self.fingerprint for l in before['listings'])
        print('PASS guest draft survived login, no automatic publication',self.delivery,flush=True)
        return form, before

    def publish(self, form):
        user = self.seller
        self.phase = 'publish'
        qa.click(form, '确认发布')
        user.prompt('签署业务消息', purpose='listing')
        form.wait_for(state='hidden')
        state = user.state()
        listing, = (l for l in state['listings'] if l['fingerprint'] == self.fingerprint)
        assert listing['active'] and listing['offchain'] and listing['seller'] == self.did
        assert listing['title'] == self.title and listing['delivery'] == self.delivery
        assert int(listing['price']) == 100_000 and qa.HASH.fullmatch(listing['id'])
        assert not any(t.get('listingId') == listing['id'] for t in state['trades'])
        self.listing_id = listing['id']
        print('PASS signed off-chain listing visible, correct DID, price and fingerprint', flush=True)

    def withdraw(self):
        user = self.seller
        self.phase = 'withdraw'
        card = user.page.locator('.grid .card').filter(has_text=self.title)
        button = card.locator(f'[data-action=withdraw][data-id="{self.listing_id}"]')
        button.click()
        form = user.page.locator('dialog[open] form[data-type=withdraw]')
        expect(form).to_contain_text(self.title)
        expect(form.locator('[name=listingId]')).to_have_value(self.listing_id)
        qa.click(form, '确认撤销')
        user.prompt('签署业务消息', purpose='listing')
        form.wait_for(state='hidden')
        expect(card).to_have_count(0, timeout=30000)
        print('PASS signed withdrawal of the new listing', flush=True)

    def run(self):
        user = self.seller
        form, before = self.guest_login()
        label = user.launcher.locator('[data-wallet-balance]')
        expect(label).to_have_text(qa.re.compile(r'^可用 [0-9.]+ 测试币$'), timeout=65000)
        available = label.inner_text()
        self.publish(form)
        self.withdraw()
        after = user.state()
        assert self.events == [('asset',False),('list',False),('list',True),
                               ('withdraw',False),('withdraw',True)]
        assert sorted(l['id'] for l in before['listings']) == sorted(l['id'] for l in after['listings'])
        assert sorted(t['id'] for t in before['trades']) == sorted(t['id'] for t in after['trades'])
        assert before['chain']['walletAccount'] == after['chain']['walletAccount'] == user.address
        expect(label).to_have_text(available, timeout=65000)
        assert not user.errors
        user.launcher.click()
        user.page.locator('[data-disconnect]').click()
        user.page.locator('[data-plugin-panel]').wait_for(state='hidden')
        user.did = None
        assert user.state()['chain']['guest']
        print('PASS listings, orders and available balance unchanged, seller logged out', flush=True)


def main():
    if not __debug__ or sys.argv[1:] not in (['--team-publish'], ['--fresh-publish'], ['--fresh-file']):
        raise SystemExit('Specify --team-publish, --fresh-publish or --fresh-file with assertions enabled')
    fresh = sys.argv[1] != '--team-publish'
    os.umask(0o077)
    assert qa.SITE == 'http://127.0.0.1:4178'
    assert Path(os.environ['CHROME_BIN']).name == 'Google Chrome for Testing'
    assert qa.HOME.is_absolute() and qa.HOME == qa.HOME.resolve()
    qa.private(qa.HOME, True)
    if fresh:
        qa.HOME = qa.private(qa.HOME / 'qa-did-221', True)
    lock = os.open(qa.HOME/'lite-team-trade.lock', os.O_CREAT|os.O_NOFOLLOW|os.O_RDWR, 0o600)
    fcntl.flock(lock, fcntl.LOCK_EX|fcntl.LOCK_NB)
    qa.devices.update(qa.read('devices.json'))
    qa.record.update(qa.read(qa.RECEIPT.name))
    assert qa.devices['seller']['network'] == 'xctest2' and qa.HASH.fullmatch(qa.record['sellerRegistration'])
    if fresh:
        assert set(qa.record) == {'sellerRegistration'} and set(qa.devices) == {'seller'}
    else:
        assert qa.record['verified'] and qa.record['delivered'] and qa.record['network']=='xctest2'
    qa.EXTENSION = qa.EXTENSION.with_name('dist-unified')
    qa.SERVICE = qa.SITE
    manifest = json.loads((qa.EXTENSION/'manifest.json').read_bytes())
    assert manifest['version'] == '2.2.7'
    assert manifest['externally_connectable']['matches'] == [qa.SITE+'/*']
    with sync_playwright() as pw, qa.actor(pw, 'seller') as seller:
        worker = next(w for w in seller.ctx.service_workers if w.url == qa.PREFIX+'protocol-unified-2.2.7.js')
        assert worker.evaluate('chrome.runtime.getManifest().version') == manifest['version']
        print('Checking local team market, QA wallet', manifest['version'], flush=True)
        Trial(seller).run()


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        frames = [(f.name, f.lineno) for f in traceback.extract_tb(exc.__traceback__)
                  if f.filename in (__file__, qa.__file__)]
        sys.exit(f'Stopped {type(exc).__name__} {frames}')
