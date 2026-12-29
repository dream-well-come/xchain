"""Re-login with the two dedicated QA devices. No payment or registration."""
import fcntl
import json
import os
import sys
import time
import traceback

from playwright.sync_api import expect, sync_playwright
import lite_team_trade as qa


def check(pw, role, ordinary=False):
    with qa.actor(pw,role) as user:
        checked = []
        prefix = qa.SITE + '/api/extension/v1/'

        def readonly(route):
            req = route.request
            path = req.url.removeprefix(prefix)
            allowed = req.method == 'GET' and (path == 'status' or path.startswith('wallet/'))
            if req.method == 'POST' and path == 'protocol/check':
                try:
                    data = req.post_data_json
                    allowed = data.get('action') == 'connect' and data.get('params') == {}
                except Exception:
                    allowed = False
            if not allowed:
                user.errors.append('non-query wallet action')
                return route.abort()
            return route.continue_()

        def community(route):
            req = route.request
            # Do not advertise the original QA seller's files as online during this read.
            if req.method == 'POST' and req.url == qa.SITE+'/api/presence':
                return route.fulfill(json={})
            if req.method != 'GET' and not (req.method == 'POST' and req.url in (
                    qa.SITE+'/api/plugin/connect',qa.SITE+'/api/plugin/authorize',qa.SITE+'/api/plugin/logout')):
                print('Blocked write',req.url.split('?')[0].rsplit('/',1)[-1][:25],flush=True)
                user.errors.append('unexpected community operation')
                return route.abort()
            return route.continue_()

        user.ctx.route(qa.SITE + '/api/**',community)
        user.ctx.route(qa.SITE + '/api/extension/**',readonly)

        def observe(response):
            if response.url.startswith(qa.SITE+'/api/extension/'):
                req = response.request
                name = 'balance' if '/wallet/' in response.url else response.url.rsplit('/',1)[-1]
                checked.append((name,response.status))
                if name in ('status','check','balance') and response.status==200:
                    try:
                        data=response.json()
                        print('Team read',name,data.get('height'),str(data.get('tip',''))[:8],data.get('status',''),flush=True)
                    except Exception:
                        pass
                if response.status!=200:
                    try:
                        detail = response.json().get('detail','')
                        cause = 'bridge' if '钱包服务暂不可用' in detail else 'node' if '节点暂不可用' in detail else 'unknown'
                    except Exception:
                        cause = 'unknown'
                    print('Wallet reply',response.status,req.method,name,cause,flush=True)
                if name not in ('status','check','balance') or req.method == 'POST' and (
                        name != 'check' or req.post_data_json['action']!='connect'):
                    user.errors.append('unexpected wallet action')
        user.ctx.on('response',observe)
        version = json.loads((qa.EXTENSION/'manifest.json').read_bytes())['version']
        assert version in ('2.2.4', '2.2.5', '2.2.6', '2.2.7')
        worker=next(w for w in user.ctx.service_workers if w.url==qa.PREFIX+f'protocol-unified-{version}.js')
        meta=worker.evaluate("""async () => [chrome.runtime.getManifest().version,
          !!(await chrome.storage.local.get('unifiedWallet')).unifiedWallet]""")
        print(role, 'Chrome version and existing QA device',meta,flush=True)
        assert meta == [version,True]
        try:
            user.login()
        except Exception:
            print('Checked endpoints', checked[-7:],user.errors[-3:],flush=True)
            status=user.page.locator('[data-plugin-panel] [role=status]')
            if status.count():
                msg=status.inner_text()
                if (not user.errors and not any(path=='/api/plugin/authorize' for path,_,_ in user.events)
                        and ('网络、区块或分支已变化' in msg or checked[-1:] in ([('check',503)], [('status',503)]))):
                    return False
                print('Login UI',qa.re.sub('[^一-鿿，。 ]','',msg)[:100],flush=True)
            raise
        state=user.state()
        assert state['chain']['walletAccount']==user.address and 'protocolBalance' not in state['chain']
        expected = '0.00011115' if ordinary else '0.001' if role=='seller' else '0'
        label = '可用 ' + expected + ' 测试币'
        expect(user.launcher.locator('[data-wallet-balance]')).to_have_text(label,timeout=65000)
        if ordinary:
            # Confirmed trades from other parties are public market history.
            assert not any(user.did in (o.get('buyer'),o.get('seller')) for o in state['trades'])
        else:
            order, = (o for o in state['trades'] if o['id']==qa.record['order'])
            assert order['status']=='confirmed' and order['settlement']=='claimed' and order['delivered']
            assert order['txId']==qa.record['txId']
            page=user.ctx.new_page()
            page.goto(qa.PREFIX+'index.html')
            assert page.url==qa.PREFIX+'index.html'
            page.locator('input[name=pass]').fill(user.secret)
            page.get_by_role('button',name='解锁',exact=True).click()
            expect(page.locator('#wallet-route')).to_have_value('community',timeout=25000)
            expect(page.locator('.amount strong')).to_have_text(expected,timeout=45000)
            assert ('balance',200) in checked
        assert not user.errors and all((name,200) in checked for name in ('check','status'))
        assert not any(p=='/api/transfer' for p,_,_ in user.events)
        user.page.bring_to_front()
        did = user.launcher.locator('[data-wallet-did]')
        for width in (1390, 1260, 1024, 768, 390, 320):
            user.page.set_viewport_size({'width':width,'height':850})
            expect(did).to_be_visible()
            assert did.inner_text()=='DID '+user.did[:8]+'…'+user.did[-6:]
            assert did.get_attribute('title')==user.did
            assert did.evaluate("""el => {
                const box = el.getBoundingClientRect()
                return box.left >= 0 && box.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1 &&
                    el.closest('header').scrollWidth <= innerWidth
            }""")
            expect(user.launcher.locator('.protocol-balance')).to_be_visible()
        user.launcher.click()
        panel = user.page.locator('[data-plugin-panel]')
        expect(panel.locator('[data-current-did]')).to_have_text(user.did)
        expect(panel).to_contain_text('1 小时')
        refresh = panel.locator('[data-refresh-balance]')
        refresh.click()
        expect(refresh).to_be_enabled(timeout=45000)
        expect(panel.locator('[data-wallet-balance]')).to_have_text(label,timeout=10000)
        print('PASS header and refreshed dialog',label,flush=True)
        # A disposable in-page clipboard keeps the host clipboard unchanged.
        user.page.evaluate("""() => {
            Object.defineProperty(navigator, 'clipboard', { configurable:true, value:{
                writeText: async text => { if (window.denyCopy) throw Error(); window.copied = text }
            }})
        }""")
        panel.locator('[data-copy-did]').click()
        expect(panel.locator('[role=status]')).to_contain_text('已复制完整 DID')
        assert user.page.evaluate('window.copied')==user.did
        user.page.evaluate('window.denyCopy=true')
        panel.locator('[data-copy-did]').click()
        expect(panel.locator('[role=status]')).to_contain_text('手动复制')
        expect(panel.locator('[data-current-did]')).to_have_text(user.did)
        print('PASS DID on six screen widths, full value, copy and denied fallback',flush=True)
        user.page.locator('[data-disconnect]').click()
        user.page.locator('[data-plugin-panel]').wait_for(state='hidden')
        assert any(path=='/api/plugin/logout' and code==200 for path,code,_ in user.events)
        user.did = None
        assert user.state()['chain']['guest']
        expect(user.launcher).to_have_text('连接钱包')
        expect(user.page.locator('[data-wallet-did], [data-current-did]')).to_have_count(0)
        assert not user.errors
        print('PASS',role,'signed login, original DID,', 'ordinary funds' if ordinary else 'paid order', 'and logout',flush=True)
        return True


def main():
    ordinary = sys.argv[1:]==['--check-ordinary']
    if not __debug__ or not ordinary and sys.argv[1:]!=['--team-login']:
        raise SystemExit('Specify --team-login or --check-ordinary with assertions enabled')
    os.umask(0o077)
    assert qa.HOME.is_absolute() and qa.HOME==qa.HOME.resolve()
    qa.private(qa.HOME,True)
    lock=os.open(qa.HOME/'lite-team-trade.lock',os.O_CREAT|os.O_NOFOLLOW|os.O_RDWR,0o600)
    fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    qa.devices.update(qa.read('devices.json'))
    qa.record.update(qa.read(qa.RECEIPT.name))
    if ordinary:
        assert set(qa.devices) == {'seller'} and qa.HASH.fullmatch(qa.record['sellerRegistration'])
    else:
        assert qa.record['verified'] and qa.record['delivered'] and qa.record['network']=='xctest2'
    qa.EXTENSION=qa.EXTENSION.with_name('dist-unified')
    qa.SERVICE=qa.SITE
    assert json.loads((qa.EXTENSION/'manifest.json').read_bytes())['version'] in ('2.2.4','2.2.5','2.2.6', '2.2.7')
    with sync_playwright() as pw:
        for role in (('seller',) if ordinary else qa.ROLES):
            # Refresh only an unsigned or cancelled login across a new block.
            for attempt in range(3):
                if check(pw,role,ordinary):
                    break
                print('Recheck login at next stable tip',flush=True)
                time.sleep(5)
            else:
                raise AssertionError('Unable to log in at a stable tip')


if __name__=='__main__':
    try:
        main()
    except Exception as e:
        frames=[(f.name,f.lineno) for f in traceback.extract_tb(e.__traceback__)
                if f.filename in (__file__,qa.__file__)]
        sys.exit(f'Check stopped {type(e).__name__} {frames}')
