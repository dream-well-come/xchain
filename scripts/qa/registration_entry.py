"""Verify the live unaffiliated guest -> wallet entry with a disposable device.

The sole signature permitted here is the community login challenge.
No faucet credentials, claims, registrations, orders or funding calls.
"""
import os
from pathlib import Path
import re
import sys
import tempfile
import traceback

from playwright.sync_api import expect, sync_playwright
import lite_team_trade as qa
import registration_device as setup
from merged_browser import check_manifest, button


def entry(user):
    def restrict(route):
        try:
            r = route.request
            assert r.url.startswith(qa.SITE + '/') and r.redirected_from is None
            if r.method != 'GET':
                assert r.method=='POST'
                data=r.post_data_json
                path=r.url[len(qa.SITE):]
                if path=='/api/extension/v1/protocol/check':
                    assert data['action']=='connect' and data['params']=={}
                elif path=='/api/plugin/connect':
                    assert data['snapshot']['status']=='unregistered' and data['snapshot']['did'] is None
                else:
                    assert path=='/api/plugin/authorize' and set(data['result'])=={'signature','publicKey'}
        except Exception:
            user.errors.append('unexpected request')
            return route.abort()
        return route.continue_()

    user.ctx.route(re.compile(r'^https?://'),restrict)
    user.launcher.click()
    user.page.locator('[data-connect-now]').click()
    user.prompt('登录身份验证')
    guide=user.page.locator('[data-plugin-panel] [role=status]')
    expect(guide).to_contain_text('尚未登记 DID', timeout=30000)
    assert not user.did and user.state()['chain']['guest']
    with user.ctx.expect_page(timeout=15000) as launched:
        button(guide,'去钱包领币或登记').click()
    page=launched.value
    page.wait_for_url(qa.PREFIX+'index.html#did')
    assert page.url==qa.PREFIX+'index.html#did'
    page.locator('input[name=pass]').fill(user.secret)
    button(page,'解锁').click()
    expect(page.get_by_role('heading',name='首次登记 DID')).to_be_visible()
    expect(page.locator('main .panel code')).to_have_text(qa.read('device.json')['ordinary'])
    expect(button(page,'复制地址并领取测试币')).to_be_enabled()
    assert not user.errors and not page.locator('form.stack .big').count()
    assert not any(k=='/api/transfer' for k,_,_ in user.events)
    print('PASS 4178 signed login proof, guest session, direct DID tab and own ordinary faucet address')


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
