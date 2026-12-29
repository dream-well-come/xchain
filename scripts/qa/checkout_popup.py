"""Disposable Chrome profile, real order signatures, intercepted I/O. Never broadcast."""
from purchase_recovery import Purchase,profile,build,H,Request
from team_balance_funding import verify,ORDINARY
from merged_browser import create,EXT,EXT_ID
import merged_browser as browser
import team_balance_funding as funding
import purchase_recovery as recovery
from unittest.mock import patch
from playwright.sync_api import sync_playwright,expect
from xchain import Transaction
from xchain.protocol import Coin
import argparse
import hashlib
import json

def main(pw,release=None):
    net=Purchase()
    with profile(pw,net) as ctx:
        home=ctx.new_page()
        create(home,net)
        expect(home.locator('.amount strong')).to_have_text('1.23')
        home.goto(EXT+'protocol.html')
        wallet=home.evaluate("async () => (await chrome.storage.local.get('unifiedWallet')).unifiedWallet")
        site=ctx.new_page()
        site.goto(browser.SITE+'/')
        from registration_popup import request,answer
        import secrets
        for action,params in [('connect',{}),('signMessage',dict(purpose='session',digest=secrets.token_hex(32)))]:
            uid,popup=request(ctx,site,params,action)
            expect(popup.locator('#origin')).to_have_text(browser.SITE)
            popup.locator('#password').fill(net.password)
            popup.locator('#approve').click()
            site.bring_to_front()
            site.wait_for_function('window.responded', polling=200)
            res=answer(site,uid)
            if action=='connect':net.daily_pub=bytes.fromhex(res['publicKey'])
        print('PASS connected to disposable wallet')
        build(net,wallet['protocol']['keys'])
        net.funds(500000,0)
        net.worker=ctx.service_workers[0]
        net.feed_worker()
        context=json.loads(net.recovery['context'])
        p=net.params['payment'].copy()
        del p['block']
        plan=dict(orderId=context[1],buyer=context[3],seller=context[4],termsHash=net.params['termsHash'],payment=p)
        order=dict(amount=net.params['prevout']['amount'],termsHash=plan['termsHash'])
        def check_denied(page, action, fields):
            msg=dict(v=1,network='xctest2',id=secrets.token_hex(16),action=action,**fields)
            result=page.evaluate('([ext,data])=>chrome.runtime.sendMessage(ext,data)',[EXT_ID,msg])
            assert not result['ok'] and result['error']['code']=='DENIED'

        popups=[]
        ctx.on('page',lambda p:popups.append(p))
        with ctx.expect_page() as evt:
            site.evaluate("""async ([plan,params,packet,details,address,release])=>{
            const {approve,useWallet,configureSeedWallet}=await import('/src/plugin-wallet.js')
            if(release) configureSeedWallet({origin:location.origin,wallet:release,walletSync:true})
            const {withPurchase}=await import('/src/wallet-recovery.js')
            const [,id,listingId,buyer,seller,amount,fingerprint,license,mode,lockFee,settleFee,commission,sellerNet,proofPolicy]=JSON.parse(details.context)
            const t={id,listingId,buyer,seller,amount,fingerprint,license,mode,lockFee,settleFee,commission,sellerNet,proofPolicy,
              status:'ordered',delivery:'key',network:'xctest2',termsHash:params.termsHash,digest:details.digest,fundingFee:'50000'}
            const state={did:buyer,trades:[t],chain:{team:true,isolated:false,plugin:true,height:3000,walletAccount:address}}
            useWallet(state)
            let polls=0
            window.historyQA=[]
            const submit=async()=>{
              let prompt=window.lockParams?{action:'signLock',params:window.lockParams,id:'L'}:{action:'fundOrder',params,lockPlan:plan,id:'F'}
              const reply=await approve(prompt,buyer,'lock',id)
              if(JSON.stringify(reply).match(/recovery|secretHash|keyHash|checkoutId|factor|lockPlan|sealedPurchase/))throw Error('bad receipt')
              if(prompt.id==='F'){
                window.funded=reply.result
                return {txId:reply.result.txid,status:'fundingPending'}
              }
              window.locked=reply.result
              return await new Promise(resolve=>{window.due=txId=>resolve({txId,status:'pending'})})
            }
            const progress={signal:new AbortController().signal,show(step){window.historyQA.push(step)},async poll(){
              const next=structuredClone(state)
              Object.assign(next.trades[0],{fundingPending:true,termsTxId:window.funded.txid,fundingHeight:window.lockParams&&polls++?3000:0})
              return next
            }}
            window.done=withPurchase(state,t,{packet:{iv:details.iv,digest:t.digest,cipher:Uint8Array.from(packet)},details},false,submit,progress).catch(e=>{window.failed=e.message})
            }""",[plan,order,list(net.cipher),net.recovery,net.protocol,release])
        popup=evt.value
        popup.bring_to_front()
        expect(popup.locator('#origin')).to_have_text(browser.SITE)
        expect(popup.locator('#approve')).to_have_text('确认备款并自动锁款')
        expect(popup.locator('#rows')).to_contain_text(plan['orderId'])
        popup.locator('#rights').check()
        popup.locator('#password').fill(net.password)
        popup.locator('#approve').click()
        site.wait_for_function('window.failed || !!window.funded', polling=200)
        assert not site.evaluate("window.failed"),site.evaluate('window.failed')
        funded=site.evaluate('window.funded')
        verify(net,order,funded,[ORDINARY])
        checkout_id=site.evaluate("""async ([orderId,buyer])=>{
          const {purchaseCheckout}=await import('/src/wallet-recovery.js')
          return purchaseCheckout(orderId,buyer).id
        }""",[plan['orderId'],plan['buyer']])
        other=ctx.new_page()
        other.goto(browser.SITE+'/')
        check_denied(other,'cancelCheckout',dict(params=dict(checkoutId=checkout_id)))
        check_denied(other,'signLock',dict(params=net.params,checkoutId=checkout_id))
        other.close()
        site.bring_to_front()
        print('PASS original tab binding and SDK verified funding')
        tx=Transaction.parse(bytes.fromhex(funded['raw']))
        old=Transaction.parse(bytes.fromhex(net.params['raw']))
        lock=Transaction((Coin.at(tx).input(),),old.outputs,locktime=H-1,expiry=H)
        net.params['raw']=lock.serialize().hex()
        site.evaluate('params=>{window.lockParams=params}',net.params)
        site.wait_for_function('window.failed || !!window.due',polling=200)
        assert not site.evaluate('window.failed'),site.evaluate('window.failed')
        signed=site.evaluate('window.locked')
        req=net.checked
        assert signed['digest']==req.digest.hex() and signed['publicKey']==req.owner.hex()
        tx=req.tx.with_script(0,req.proof(bytes.fromhex(signed['signature'])))
        assert Request(dict(req.payload,raw=tx.serialize().hex()),True).signed==tx
        outcome=site.evaluate('txid=>{window.due(txid);return window.done}',tx.txid)
        assert '凭据已保存在钱包' in outcome['notice']
        print('PASS automatic lock SDK verified, purchase saved, progress',site.evaluate('window.historyQA'))

        check_denied(site,'signLock',dict(params=net.params,checkoutId=checkout_id))
        assert len(popups)==2 and popups[0]==popup and popups[1]==other
        print('PASS one approval window and no replay')

if __name__=='__main__':
    if not __debug__:
        raise RuntimeError('Assertions required')
    parser=argparse.ArgumentParser()
    parser.add_argument('--seed',action='store_true',help='Test the market.example.org HTTPS build')
    args=parser.parse_args()
    with sync_playwright() as pw:
        if args.seed:
            import seed_wallet as seed
            release=json.loads((seed.BUILD/'release.json').read_text())
            assert release['id']==EXT_ID and release['origin']==seed.SITE
            assert release['sha256']==hashlib.sha256((seed.BUILD/release['file']).read_bytes()).hexdigest()
            config=dict(SITE=seed.SITE,COMMUNITY=seed.API,DENIED_SITE=browser.SITE)
            with patch.multiple(browser,**config), patch.multiple(funding,**config), \
                    patch.multiple(recovery,SITE=seed.SITE,COMMUNITY=seed.API,DIST=seed.DIST):
                main(pw,release)
        else:
            main(pw)
