"""Verify the live unaffiliated guest -> wallet entry with a disposable device.

Only grant the site read access. No login or transaction signature is needed.
No faucet credentials, claims, registrations, orders or funding calls.
"""
import os
from pathlib import Path
import re
import sys
import tempfile
import traceback
import time

from playwright.sync_api import expect, sync_playwright
import lite_team_trade as qa
import registration_device as setup
from merged_browser import check_manifest, button


def registration_window(user):
    user.launcher.click()
    user.page.locator('[data-connect-now]').click()
    panel=user.page.locator('[data-plugin-panel]')
    guide=panel.locator('[role=status]')
    deadline=time.monotonic()+90
    granted=False
    while time.monotonic()<deadline:
        for page in user.ctx.pages:
            if page.url == qa.PREFIX+'index.html#did':
                expect(guide).to_contain_text('尚未登记 DID')
                assert not user.did and user.state()['chain']['guest']
                return page
            if not granted and page.url.startswith(qa.PREFIX+'protocol.html#'):
                user.prompt('连接网页')
                granted=True
        if panel.locator('[data-connect-now]:enabled').count() and not panel.get_by_role('button',name='打开登记钱包').count():
            break
        user.page.wait_for_timeout(200)
    print('Registration guide',re.sub('[^一-鿿，。 ]','',guide.inner_text())[:120],flush=True)
    raise AssertionError('Registration window did not open')


def entry(user):
    def restrict(route):
        try:
            r = route.request
            assert r.url.startswith(qa.SITE + '/') and r.redirected_from is None
            if r.method != 'GET':
                assert r.method=='POST'
                data=r.post_data_json
                path=r.url[len(qa.SITE):]
                assert path=='/api/extension/v1/protocol/check'
                assert data['action']=='connect' and data['params']=={}
        except Exception:
            user.errors.append('unexpected request')
            return route.abort()
        return route.continue_()

    user.ctx.route(re.compile(r'^https?://'),restrict)
    page=registration_window(user)
    assert page.url==qa.PREFIX+'index.html#did'
    page.locator('input[name=pass]').fill(user.secret)
    button(page,'解锁').click()
    expect(page.get_by_role('heading',name='首次登记 DID')).to_be_visible()
    expect(page.locator('main .panel code')).to_have_text(qa.read('device.json')['ordinary'],timeout=65000)
    expect(button(page,'复制地址并领取测试币')).to_be_enabled()
    assert not user.errors and not page.locator('form.stack .big').count()
    assert all(k=='/api/extension/v1/protocol/check' for k,_,_ in user.events)
    user.page.locator('[data-plugin-panel] button[aria-label="关闭"]').click()
    expect(user.page.locator('[data-plugin-panel]')).to_have_count(0)
    print('PASS 4178 guest, direct DID window and own ordinary faucet address without a login signature or payment')


def main():
    if not __debug__ or sys.argv[1:]!=['--check-entry']:
        raise SystemExit('Use --check-entry with assertions enabled')
    check_manifest()
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix='xchain-entry-') as folder:
        root=Path(folder).resolve()
        os.environ['WEB3AI_LITE_HOME']=str(root)
        sys.argv[1:]=['--prepare-device']
        setup.main()
        qa.HOME=qa.private(root/'qa-did-221',True)
        qa.devices.update(qa.read('devices.json'))
        qa.EXTENSION=qa.EXTENSION.with_name('dist-unified')
        qa.SERVICE=qa.SITE
        with sync_playwright() as pw, qa.actor(pw,'seller') as user:
            entry(user)


if __name__=='__main__':
    try:
        main()
    except Exception as exc:
        print('STOP',type(exc).__name__,[(f.name,f.lineno) for f in traceback.extract_tb(exc.__traceback__)
              if f.filename in (__file__,setup.__file__,qa.__file__)],flush=True)
        sys.exit(1)
