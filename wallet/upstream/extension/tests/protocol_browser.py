"""Headless disposable Chromium smoke test. Intercepts all HTTP(S) without ever contacting a node."""
import os
import copy
import hashlib
import re
import secrets
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
from playwright.sync_api import sync_playwright
from protocol_vectors import vectors
from xchain.team import GENESIS, CHECKPOINT
from xchain import Transaction, TxOutput, address_script
from xchain.protocol import Record


def test_browser():
    extension=Path(os.environ.get('EXTENSION_DIR',Path(__file__).resolve().parents[1]/'dist')).resolve()
    assert (extension/'protocol-worker.js').is_file()
    base='http://127.0.0.1:4178'
    api=os.environ.get('WALLET_ORIGIN','http://127.0.0.1:24971')
    assert api in ('http://127.0.0.1:24961','http://127.0.0.1:24971','http://127.0.0.1:24972')
    team=api.endswith(':24972')
    gateway_status=api+'/v1/status'
    protocol=api+'/v1/protocol/check'
    lab_fields=dict(lab=True,checkpoint=None,teamAnchor=None)
    team_fields=dict(checkpoint=CHECKPOINT,teamAnchor='59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6')
    state_fields=team_fields if team else lab_fields
    invalid_mode=False
    mismatched_tip=False
    mismatch_tx=False
    opts={'headless':True,'args':['--disable-extensions-except='+str(extension),'--load-extension='+str(extension),
        '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=http://127.0.0.1:1','--proxy-bypass-list=<-loopback>',
        '--disable-background-networking','--disable-sync','--disable-component-update','--no-first-run']}
    if os.environ.get('CHROME_BIN'):
        opts['executable_path']=os.environ['CHROME_BIN']
    else:
        opts['channel']='chromium'
    password=secrets.token_hex(16)
    block=2345 if team else 120
    height=block-1
    tip='c3'*32
    stored=None
    registered=False
    ordinary_address=None
    changed_input=False
    mismatched_funding_tip=False
    observed_txid=None
    observed_address=False
    newly_received=False
    paused=None
    limited={}
    with tempfile.TemporaryDirectory(prefix='xchain-protocol-') as home, sync_playwright() as pw:
        ctx=pw.chromium.launch_persistent_context(home,**opts)
        ctx.set_default_timeout(8000)
        def intercept(route):
            nonlocal stored, observed_address
            rq=route.request
            if limited.get(rq.url,0)>0:
                limited[rq.url]-=1
                return route.fulfill(status=429,headers={'Retry-After':'0'},json={'detail':'busy'})
            if rq.url==gateway_status:
                assert rq.method=='GET'
                fields=dict(state_fields)
                if invalid_mode:
                    fields['lab']=team
                status=dict(network='xctest2',genesis=GENESIS,feePerKb=1000,dust=3829,height=height,
                            tip='25'*32 if mismatched_tip else tip, **fields)
                return route.fulfill(json=status)
            if rq.url.startswith(api+'/v1/wallet/'):
                assert rq.method == 'GET' and stored and ordinary_address
                uri = urlsplit(rq.url)
                assert unquote(uri.path.removeprefix('/v1/wallet/')) == ordinary_address
                assert parse_qs(uri.query, strict_parsing=True, keep_blank_values=True) == {
                    'account': [stored['address']], 'daily': [first['result']['account']['keys'][0]]}
                utxos = [
                    dict(txid=('2c' if changed_input else '2a')*32, vout=0, amount=220000,
                         script=address_script(ordinary_address).hex()),
                    dict(txid='2b'*32, vout=1, amount=180000,
                         script=address_script(stored['address']).hex()),
                ]
                if observed_txid:
                    utxos=[]
                if newly_received:
                    utxos.append(dict(txid='4b'*32,vout=0,amount=900000,
                                       script=address_script(ordinary_address).hex()))
                history = [] if not observed_txid else [dict(txid=observed_txid,delta=-50000,
                    confirmations=1,state='confirmed',time=1,height=height,fee=50000)]
                return route.fulfill(json=dict(
                    network='xctest2',genesis=GENESIS,feePerKb=1000,dust=3829,height=height,
                    tip='fe'*32 if mismatched_funding_tip else tip, **state_fields,
                    address=ordinary_address,account=stored['address'],available=sum(c['amount'] for c in utxos),
                    reserved=[],locked=0,immature=0,pending=0,utxos=utxos,history=history))
            if rq.url==protocol:
                assert rq.method=='POST'
                data=rq.post_data_json
                required={'account','publicKey','refundPublicKey','action','params'}
                if data['action']=='signLock':
                    required.add('ordinaryAddress')
                    assert ordinary_address and data['ordinaryAddress']==ordinary_address
                    observed_address=True
                assert set(data)==required
                if stored is None:
                    stored=vectors({k:data[k] for k in ('account','publicKey','refundPublicKey')},block)
                check=dict(height=height,tip=tip)
                if data['action']=='connect' and not data['params']:
                    check.update({k:data[k] for k in ('account','publicKey','refundPublicKey')})
                    check.update(network='xctest2',did='11'*32 if registered else None,address=stored['address'],status=paused or ('active' if registered else 'unregistered'))
                else:
                    entry=next(i for i in stored['entries'] if i['action']==data['action'] and i['params']==data['params'])
                    check.update(digest=entry['digest'])
                    if mismatch_tx: check['tip']='42'*32
                return route.fulfill(json=check)
            if rq.url in [base+'/',base.replace('4178','4179')+'/',base.replace('4178','4180')+'/']:
                return route.fulfill(body='<title>Independent protocol test</title>',content_type='text/html')
            return route.abort()
        ctx.route(re.compile(r'^https?://'),intercept)
        worker=ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
        ext=worker.url.split('/')[2]
        page=ctx.new_page()
        page.goto(base)
        def send(action='connect',params=None,nonce=None):
            r=dict(v=1,id=nonce or secrets.token_hex(16),network='xctest2',action=action,params=params or {})
            page.evaluate('([id,r])=>{window.reply=chrome.runtime.sendMessage(id,r)}',[ext,r])
        def reply():
            return page.evaluate('window.reply')
        def prompt(*args):
            with ctx.expect_page(lambda x: 'protocol.html#' in x.url) as modal:
                send(*args)
            popup=modal.value
            popup.locator('#approve').wait_for(state='visible')
            mode=popup.locator('#mode').inner_text()
            assert ('团队测试链 · 本机跟随节点' if team else '本机隔离链') in mode
            unit_notice=popup.locator('#limits').inner_text()
            assert '需独立专家审查' in unit_notice and '100,000,000 最小单位' in unit_notice and '1 块约 2 分钟' in unit_notice
            assert popup.locator('#origin').is_visible() and popup.locator('#origin').inner_text()==page.url.rstrip('/')
            assert '钱包密码' in popup.locator('#password-label').inner_text()
            assert '协议钱包密码' not in popup.locator('body').inner_text()
            if popup.locator('#title').inner_text()=='登录身份验证':
                popup.set_viewport_size(dict(width=490,height=745))
                assert popup.evaluate('''() => window.scrollY===0 && document.documentElement.scrollWidth<=innerWidth &&
                    document.getElementById('approve').getBoundingClientRect().bottom<=innerHeight''')
            return popup
        def capture(popup,name):
            if not os.getenv('WALLET_QA_IMAGES'):return
            popup.set_viewport_size(dict(width=490,height=745))
            assert popup.evaluate('document.documentElement.scrollWidth <= innerWidth')
            assert popup.locator('#password').input_value()==''
            popup.screenshot(path=Path(os.environ['WALLET_QA_IMAGES'])/name,full_page=True)
        def check_creation(popup):
            notice=popup.locator('#notice').inner_text()
            assert 'xChain 通用钱包' in notice and '一份加密备份' in notice
            assert '恢复' in popup.locator('#home').inner_text()
            assert popup.locator('#home').evaluate('e=>e.href')=='chrome-extension://'+ext+'/index.html'
            assert '默认约 2 天' in popup.locator('#recovery').inner_text()
            assert '仅在发起账户找回时生效' in popup.locator('#recovery').inner_text()
            delay=popup.locator('#delay')
            assert popup.locator('#advanced summary').inner_text()=='高级设置'
            assert not delay.is_visible()
            popup.click('#advanced summary')
            assert delay.is_visible() and delay.input_value()=='1440'
            for blocks in ('719', '5041', '720.5', ''):
                delay.fill(blocks)
                assert not delay.evaluate('e=>e.checkValidity()')
            for blocks,days in (('720','1'),('5040','7'),('1440','2')):
                delay.fill(blocks)
                assert delay.evaluate('e=>e.checkValidity()')
                assert '约 '+days+' 天' in popup.locator('#duration').inner_text()
            popup.click('#advanced summary')
            assert not delay.is_visible()
        def check_message(popup,params):
            purpose=params['purpose']
            if purpose=='session':
                assert popup.locator('#title').inner_text()=='登录身份验证'
                assert popup.locator('#approve').inner_text()=='确认登录'
                assert '不支付资金' in popup.locator('#notice').inner_text()
                assert '登录身份验证' in popup.locator('#rows').inner_text()
                assert 'session' not in popup.locator('#rows').inner_text()
            else:
                assert popup.locator('#title').inner_text()=='签署业务消息'
                assert popup.locator('#approve').inner_text()=='确认签字'
                assert '不支付资金' not in popup.locator('#notice').inner_text()
                assert purpose in popup.locator('#rows').inner_text()
            assert popup.locator('#technical summary').inner_text()=='查看技术详情'
            assert not popup.locator('#digests').is_visible()
            prefix=('xchain-web/1\0'+page.url.rstrip('/')+'\0'+purpose+'\0').encode()
            digest=hashlib.sha256(prefix+bytes.fromhex(params['digest'])).hexdigest()
            before=popup.locator('body').inner_text()
            assert params['digest'] not in before and digest not in before
            popup.click('#technical summary')
            assert popup.locator('#digests').is_visible()
            assert popup.locator('#digests dt').all_text_contents()==['网页提供的业务摘要','含来源与用途的消息摘要']
            assert popup.locator('#digests dd').all_text_contents()==[params['digest'],digest]
            popup.click('#technical summary')
        def check_four(popup,entry):
            p=entry['params']['payment']
            tags=popup.locator('#rows dt').all_text_contents()
            values=popup.locator('#rows dd').all_text_contents()
            def value(label):
                indices=[i for i,k in enumerate(tags) if k.startswith(label)]
                assert len(indices)==1
                return values[indices[0]]
            assert value('① 领取方')==p['claimant']
            assert value('② 退款方')==p['refundKey']
            assert value('③ 本金退回原账户')==stored['address']
            assert value('④ 到账后可直接支出')==p['refundAccount']['keys'][0]
            assert value('备用钥匙')==p['refundAccount']['keys'][1]
            assert value('恢复钥匙')==p['refundAccount']['keys'][2]
            assert str(p['refundAccount']['delay']) in value('原账户权限')
            assert value('秘密承诺')==p['secretHash']
            assert '签字加秘密' in popup.locator('#notice').inner_text()
            assert '退款方' in popup.locator('#consent').inner_text()
            assert popup.locator('#rights').evaluate('e=>e.required && !e.checked && !e.checkValidity()')
            popup.fill('#password',password)
            popup.click('#approve')
            assert popup.locator('#rights').evaluate('e=>!e.checked && !e.checkValidity()')
        def approve(popup,first=False,lock=False):
            popup.fill('#password',password)
            if first:
                popup.fill('#repeat',password)
            if lock:
                popup.check('#rights')
            popup.click('#approve')
            return reply()
        try:
            nonce=secrets.token_hex(16)
            create=prompt('connect',{},nonce)
            capture(create,'01-create.png')
            check_creation(create)
            first=approve(create,True)
            assert first['ok'] and first['result']['account']['delay']==1440
            assert first['result']['walletFunding'] is True
            assert 'ordinaryAddress' not in first['result']
            ordinary_address=worker.evaluate('async () => (await chrome.storage.local.get("unifiedWallet")).unifiedWallet.ordinary.address')
            assert ordinary_address != first['result']['address']
            refund_hash=hashlib.sha256(bytes.fromhex(first['result']['refundPublicKey'])).hexdigest()
            send(nonce=nonce)
            assert reply()['error']['code']=='REPLAY'
            print('PASS unified first connection, recovery period defaults and bounds, replay',flush=True)
            send()
            assert reply()['result']['status']=='unregistered'
            msg={'purpose':'session','digest':'01'*32}
            for route in (gateway_status,protocol):
                limited[route]=1
                send()
                assert reply()['ok'] and limited[route]==0
                limited[route]=2
                send()
                assert reply()['error']['code']=='UNAVAILABLE' and limited[route]==0
            print('PASS explicit 429 allows one read retry per endpoint, repeated 429 stops',flush=True)
            invalid_mode=True
            send()
            assert reply()['error']['code']=='NETWORK'
            invalid_mode=False
            mismatched_tip=True
            limited[protocol]=1
            send()
            assert reply()['error']['code']=='NETWORK'
            mismatched_tip=False
            popup=prompt('signMessage',msg)
            invalid_mode=True
            assert approve(popup)['error']['code']=='NETWORK'
            invalid_mode=False
            print('PASS ' + ('team follower' if team else 'isolated') + ' mode, reject wrong gateway mode on connect and before signing, reject mismatched tip',flush=True)
            popup=prompt('signMessage',msg)
            popup.click('#reject')
            assert reply()['error']['code']=='DENIED'
            popup=prompt('signMessage',msg)
            popup.close()
            assert reply()['error']['code']=='DENIED'
            login=prompt('signMessage',msg)
            capture(login,'02-login.png')
            check_message(login,msg)
            assert len(approve(login)['result']['signature'])==4840
            for change in ('e=>e.textContent="changed"','e=>e.remove()'):
                altered=prompt('signMessage',msg)
                altered.locator('#digests dd').first.evaluate(change)
                assert approve(altered)['error']['code']=='MISMATCH'
            locked=prompt('signMessage',msg)
            locked.fill('#password',password)
            worker.evaluate('()=>chrome.storage.local.set({lockedAt: Date.now()})')
            assert reply()['error']['code']=='DENIED'
            print('PASS altered details blocked, manual lock cancels pending signing',flush=True)
            changed=prompt('signMessage',msg)
            changed.locator('#origin').evaluate('e=>e.textContent="another.invalid"')
            assert approve(changed)['error']['code']=='MISMATCH'
            send('signMessage',{**msg,'raw':stored['entries'][2]['params']['raw']})
            assert reply()['error']['code']=='INVALID'
            print('PASS reject, close, login only, both digests, changed origin and embedded transaction blocked',flush=True)
            for index in [0,2,3,4]:
                if index==2:
                    registered=True
                    send()
                    connected=reply()['result']
                    assert connected['status']=='active' and connected['walletFunding'] is True
                    assert 'ordinaryAddress' not in connected
                    funding=dict(amount=300000,termsHash='5b'*32)
                    for patch in (dict(to=ordinary_address),dict(amount=0),dict(raw='01')):
                        send('fundOrder',{**funding,**patch})
                        assert reply()['error']['code']=='INVALID'
                    send('fundOrder',{**funding,'amount':400000})
                    assert reply()['error']['code']=='BALANCE'
                    mismatched_funding_tip=True
                    send('fundOrder',funding)
                    assert reply()['error']['code']=='NETWORK'
                    mismatched_funding_tip=False
                    denied=prompt('fundOrder',funding)
                    denied.click('#reject')
                    assert reply()['error']['code']=='DENIED'
                    stale=prompt('fundOrder',funding)
                    changed_input=True
                    assert approve(stale)['error']['code']=='MISMATCH'
                    changed_input=False
                    funding_view=prompt('fundOrder',funding)
                    assert funding_view.locator('#approve').inner_text()=='确认备款'
                    assert '普通收款和协议账户' in funding_view.locator('#rows').inner_text()
                    assert '0.0035 测试币' in funding_view.locator('#rows').inner_text()
                    assert '单独' in funding_view.locator('#notice').inner_text()
                    assert '确认登录' not in funding_view.locator('body').inner_text()
                    prepared=approve(funding_view)['result']
                    assert set(prepared)=={'txid','raw'}
                    tx=Transaction.parse(bytes.fromhex(prepared['raw']))
                    assert tx.txid==prepared['txid']
                    assert [(i.txid,i.vout) for i in tx.inputs]==[('2a'*32,0),('2b'*32,1)]
                    account_script=address_script(stored['address'])
                    assert tx.outputs==(TxOutput(300000,account_script),TxOutput(50000,account_script),
                                        TxOutput(0,Record.data_hash(bytes.fromhex(funding['termsHash'])).script))
                    # Both signed inputs remain reserved before submission. The new
                    # larger receipt must not replace either input on a retry.
                    send('fundOrder',{**funding,'termsHash':'6b'*32})
                    assert reply()['error']['code']=='BALANCE'
                    newly_received=True
                    retry=prompt('fundOrder',funding)
                    assert prepared['txid'] in retry.locator('#rows').inner_text()
                    assert approve(retry)['result']==prepared
                    observed_txid=tx.txid
                    send('fundOrder',funding)
                    assert reply()['error']['code']=='REPLAY'
                    observed_txid=None
                    send('fundOrder',funding)
                    assert reply()['error']['code']=='REPLAY'
                    print('PASS mixed funding, pre-broadcast hold, new receipt, fee budget, tip and selected inputs, refusal, exact retry and replay prevention',flush=True)
                    for purpose,label in [('listing','签署挂单'),('order','签署订单')]:
                        request={**msg,'purpose':purpose}
                        message=prompt('signMessage',request)
                        check_message(message,request)
                        assert label in message.locator('#rows').inner_text()
                        message.click('#reject')
                        assert reply()['error']['code']=='DENIED'
                    other={**msg,'purpose':'session.new'}
                    message=prompt('signMessage',other)
                    check_message(message,other)
                    message.click('#reject')
                    assert reply()['error']['code']=='DENIED'
                if index==4:
                    height=block+36
                entry=stored['entries'][index]
                send(entry['action'],{**entry['params'],'purpose':'session'})
                assert reply()['error']['code']=='INVALID'
                if index==2:
                    disguised=prompt(entry['action'],entry['params'])
                    disguised.locator('#title').evaluate('e=>e.textContent="登录身份验证"')
                    assert approve(disguised)['error']['code']=='MISMATCH'
                if index==3:
                    changed=prompt('signLock',entry['params'])
                    mismatch_tx=True
                    assert approve(changed,lock=True)['error']['code']=='NETWORK'
                    mismatch_tx=False
                    print('PASS lock rejected on transaction-check branch drift after preview',flush=True)
                    for field in ('secretHash','claimant','refundKey','refundAccount','sellerAccount'):
                        invalid=copy.deepcopy(entry['params'])
                        del invalid['payment'][field]
                        send('signLock',invalid)
                        assert reply()['error']['code']=='INVALID'
                    for mark in ('①','②','③','④'):
                        incomplete=prompt('signLock',entry['params'])
                        incomplete.locator('#rows dt').filter(has_text=mark).evaluate('e=>e.nextElementSibling.remove()')
                        assert approve(incomplete,lock=True)['error']['code']=='MISMATCH'
                    print('PASS missing secret or authority and each missing displayed permission rejected',flush=True)
                view=prompt(entry['action'],entry['params'])
                assert view.locator('#title').inner_text()=={0:'登记协议身份',2:'签署备款交易',3:'签署条件锁款',4:'签署到期退款'}[index]
                assert '确认登录' not in view.locator('body').inner_text()
                assert '不支付资金' not in view.locator('#notice').inner_text()
                assert not view.locator('#technical').is_visible()
                assert view.locator('#rows dt').filter(has_text='本笔手续费').is_visible()
                assert view.locator('#rows dt').filter(has_text='交易签字摘要').is_visible()
                if index==3:
                    check_four(view,entry)
                    print('PASS four rights match SDK including original spending keys; unchecked consent blocks signing',flush=True)
                result=approve(view,lock=index==3)
                assert result['ok'] and result['result']['digest']==entry['digest']
            assert observed_address
            print('PASS registration, funding, lock and refund remain explicit, session-like messages and disguised transactions never treated as login',flush=True)
            for paused in ('pending','conflict','recovering'):
                send()
                assert reply()['result']['status']==paused
                warning=prompt('signMessage',msg)
                assert '暂停新业务' in warning.locator('#notice').inner_text()
                assert approve(warning)['ok']
                for purpose in ('listing','order','session.new'):
                    send('signMessage',{**msg,'purpose':purpose})
                    assert reply()['error']['code']=='IDENTITY'
                send('fundOrder',funding)
                assert reply()['error']['code']=='IDENTITY'
                for index in (0,2,3):
                    entry=stored['entries'][index]
                    send(entry['action'],entry['params'])
                    assert reply()['error']['code']=='IDENTITY'
                assert approve(prompt('signRefund',stored['entries'][4]['params']))['ok']
                print('PASS '+paused+' session and original refund only, no new business',flush=True)
            paused=None
            send()
            assert reply()['result']['status']=='active'
            popup=prompt('signMessage',msg)
            tip='dd'*32
            assert approve(popup)['error']['code']=='NETWORK'
            popup=prompt('signMessage',msg)
            panel=ctx.new_page()
            panel.goto('chrome-extension://'+ext+'/protocol.html')
            panel.locator('[data-revoke]').wait_for(state='visible')
            assert panel.locator('#home').inner_text()=='返回钱包首页'
            assert panel.locator('#home').evaluate('e=>e.href')=='chrome-extension://'+ext+'/index.html'
            assert '1440 块' in panel.locator('#rows').inner_text()
            assert panel.locator('dt').filter(has_text='本机退款钥匙').evaluate('e=>e.nextElementSibling.textContent')==refund_hash
            print('PASS refund authority manager displays only public fingerprint',flush=True)
            panel.locator('[data-revoke]').click()
            assert reply()['error']['code']=='DENIED'
            send('signMessage',msg)
            assert reply()['error']['code']=='DENIED'
            page.goto(base.replace('4178','4179'))
            send('signMessage',msg)
            assert reply()['error']['code']=='DENIED'
            stale=prompt()
            stale.fill('#password',password)
            worker.evaluate('()=>chrome.storage.local.set({unifiedEpoch:crypto.randomUUID()})')
            assert reply()['error']['code']=='DENIED'
            send('signMessage',msg)
            assert reply()['error']['code']=='DENIED'
            assert approve(prompt())['ok']
            print('PASS password revision cancels first approval and requires new permission',flush=True)
            page.evaluate('()=>{const f=document.createElement("iframe");f.src="/"; document.body.append(f)}')
            frame=page.frames[1]
            frame.wait_for_url('**:4179/')
            bad=frame.evaluate('id=>chrome.runtime.sendMessage(id,{})',ext)
            assert bad['error']['code']=='ORIGIN'
            page.goto(base.replace('4178','4180'))
            blocked=page.evaluate('async id=>{try {await chrome.runtime.sendMessage(id,{});return false}catch{return true}}', ext)
            assert blocked
            print('PASS branch change, revoke while signing, second app, frame and disallowed port',flush=True)
            # Only the disposable profile's synthetic encrypted records are used here.
            # Keep these in the extension page and never pass wallet data to a website.
            page.goto(base)
            assert panel.evaluate("""async () => {
                const {unifiedWallet:w}=await chrome.storage.local.get('unifiedWallet')
                if (w?.format!=='xchain-unified-v2' || !w.ordinary || !w.protocol) return false
                window.fixture={vault:w.ordinary, protocolWallet:w.protocol}
                return true
            }""")
            for keys in (['vault'],['protocolWallet'],['vault','protocolWallet']):
                panel.evaluate("""async keys => {
                    await chrome.storage.local.remove(['vault','protocolWallet','unifiedWallet','unifiedEpoch'])
                    const records=Object.fromEntries(keys.map(k=>[k,window.fixture[k]]))
                    await chrome.storage.local.set(records)
                }""",keys)
                with ctx.expect_page(lambda x: 'protocol.html#' in x.url) as modal:
                    send()
                legacy=modal.value
                legacy.locator('#dismiss').wait_for(state='visible')
                assert '合并' in legacy.locator('#notice').inner_text()
                assert '首页合并' in legacy.locator('#home').inner_text()
                assert not legacy.locator('#form').is_visible()
                assert not legacy.locator('#approve').is_visible()
                legacy.click('#dismiss')
                assert reply()['error']['code']=='DENIED'
                assert panel.evaluate("""async keys => {
                    const stored=await chrome.storage.local.get(['vault','protocolWallet','unifiedWallet','unifiedEpoch'])
                    return Object.keys(stored).length===keys.length &&
                        keys.every(k=>JSON.stringify(stored[k])===JSON.stringify(window.fixture[k]))
                }""",keys)
            print('PASS old ordinary, protocol and both records redirect to merge without overwrite or approval',flush=True)
            # Exercise a fresh profile state and ensure a collapsed custom choice is persisted.
            panel.evaluate("""async () => {
                await chrome.storage.local.remove(['vault','protocolWallet'])
                delete window.fixture
            }""")
            stored=None
            registered=False
            custom=prompt()
            custom.click('#advanced summary')
            custom.fill('#delay','2160')
            custom.click('#advanced summary')
            assert '2160 块' in custom.locator('#duration').inner_text()
            result=approve(custom,True)
            assert result['ok'] and result['result']['account']['delay']==2160
            panel.reload()
            panel.locator('#rows').get_by_text('2160 块',exact=False).wait_for()
            panel.click('#home')
            panel.wait_for_url('chrome-extension://'+ext+'/index.html')
            print('PASS custom recovery period survives creation, manager returns to wallet home',flush=True)
        finally:
            ctx.close()


if __name__=='__main__':
    test_browser()
