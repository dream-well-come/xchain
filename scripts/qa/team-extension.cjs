// Run only against R9 QA roles. A single fixed external top-up and a single order.
// Browser profiles, sessions and encrypted local data never enter the release.
'use strict'
const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process')
const {chromium}=require('playwright'),{setTimeout:pause}=require('node:timers/promises')
const {openAssessment,marketTab}=require('../../market/community/verify-workspace.cjs')
const {createHash}=require('node:crypto')
const revision=process.argv[3]==='--r10'
const dir=path.resolve(__dirname,'../../logs',revision?'r10':'r9'),home=process.env.WEB3AI_HOME
const site='http://127.0.0.1:4197',ext='chrome-extension://ihpkbjialaeinjjmineoaipgfkjbgall/'
const roundTrip=process.argv[3]==='--return'
const money='250000',price='100000',contexts=[]
const read=n=>JSON.parse(fs.readFileSync(path.join(home,n+'.json')))
const log=(...args)=>console.log(new Date().toISOString(),...args)
const word=x=>/^[a-f0-9]{64}$/.test(x),check=(x,label='invariant')=>{if(!x)throw Error(label)}
const click=(p,name)=>p.getByRole('button',{name,exact:true}).click()
const modal=p=>p.locator('dialog[open]')
const action=(p,name)=>p.waitForResponse(r=>r.url()===site+'/api/transfer'&&r.request().postDataJSON().action===name)
let step='prepare',j,save,did,auth,secret
function setup(){
  process.umask(0o077)
  check(process.argv.length===(roundTrip||revision?4:3)&&process.argv[2]==='--team'&&process.env.WEB3AI_TEAM==='1')
  check(path.isAbsolute(home)&&(fs.statSync(home).mode&63)===0)
  const run=read('team-trade-receipt')
  check(run.mode==='--team'&&run.network==='xctest2'&&word(run.listing)&&run.orders.buyer.verified)
  did=read('identities');auth=read('access')
  const name=revision?'chrome-receipt-r10':'chrome-receipt'
  const file=path.join(home,name+'.json')
  const id=revision?createHash('sha256').update('R10/'+run.run).digest('hex'):run.run
  const title=(revision?'R10 测试币验收 ':'R9 直传验收 ')+id.slice(0,8)
  j=fs.existsSync(file)?read(name):{run:id,title,price,topUp:money}
  check(j.run===id&&j.price===price&&j.topUp===money&&j.title===title)
  if(revision){
    const old=read('chrome-receipt')
    check(old.run===run.run&&old.completed&&old.accepted&&old.remaining==='0'&&old.returnTransfer?.confirmed)
    check(/^xctesttwo:[a-z0-9]{61}$/.test(old.address)&&(!j.address||j.address===old.address))
    j.address=old.address
  }
  fs.mkdirSync(dir,{recursive:true,mode:0o700})
  save=fields=>{
    Object.assign(j,fields)
    fs.writeFileSync(file+'.tmp',JSON.stringify(j,null,2)+'\n',{mode:0o600,flush:true})
    fs.renameSync(file+'.tmp',file)
    log(step,JSON.stringify(fields))
  }
}
async function context(role){
  const extension=path.resolve(__dirname,'../../wallet/dist')
  const ctx=await chromium.launchPersistentContext(path.join(home,'qa-browser-'+role),{
    executablePath:process.env.WALLET_QA_CHROME,viewport:{width:1380,height:1050},headless:true,
    ignoreDefaultArgs:['--disable-extensions'],args:['--disable-background-networking','--disable-sync',
    '--disable-component-update','--disable-save-password-bubble',...(role==='buyer'?
    ['--load-extension='+extension,'--disable-extensions-except='+extension]:['--disable-extensions'])]})
  contexts.push(ctx)
  ctx.setDefaultTimeout(55000)
  await ctx.route('**/*',route=>{
    const url=new URL(route.request().url())
    return [site,'http://127.0.0.1:24961'].includes(url.origin)||url.href.startsWith(ext)?route.continue():route.abort()
  })
  return ctx
}
async function login(ctx,role){
  step='login '+role
  await ctx.clearCookies(); const p=await ctx.newPage()
  await p.goto(site+'/login.html')
  await p.locator('#token').fill(auth[role])
  await p.locator('#login button').click()
  await p.waitForURL(site+'/wallet.html')
  await p.locator('#wallet-status[data-state=ready]').waitFor()
  const w=await api(p,'wallet')
  check(w.network==='xctest2'&&w.mode==='team'&&w.did===did[role]&&w.address===read('profiles')[role].address)
  return p
}
async function api(p,url,body){
  for(let i=0;i<5;i++){
    const [status,v]=await p.evaluate(async([url,body])=>{
      const r=await fetch('/api/'+url,{cache:'no-store',redirect:'error',...(body?{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})})
      return [r.status,await r.json()]
    },[url,body])
    if(!body&&status===503){await pause(2000);continue}
    check(status===200&&!v.error,'http '+url+' '+status)
    return v
  }
  throw Error('read timeout')
}
async function extension(ctx,b){
  step='extension setup'
  const w=await ctx.newPage()
  await w.goto(ext+'index.html')
  check(await w.evaluate(()=>chrome.runtime.getManifest().version_name==='1.2.0 · Web3AI R9'))
  secret=execFileSync(process.env.XCHAIN_PYTHON,['-B','-c',
    'import sys;sys.path.insert(0,"scripts/team");from keys import seed; print(seed("qa-r9-chrome-pass",sys.argv[1]=="new").hex())',
    j.address?'existing':'new'],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
  check(word(secret))
  if(!j.address){
    await click(w,'创建钱包')
    for(const name of ['pass','repeat'])await w.locator('input[name='+name+']').fill(secret)
    await click(w,'创建并加密')
    const address=await w.locator('code').innerText()
    check(/^xctesttwo:[a-z0-9]{61}$/.test(address))
    save({address})
    await click(w,'进入钱包')
  }else{
    check(await w.evaluate(async()=> (await chrome.storage.local.get('vault')).vault.address)===j.address)
    await w.locator('input[name=pass]').fill(secret)
    await click(w,'解锁')
  }
  await w.locator('footer .live').waitFor()
  if(j.funding)return w
  step='top up extension'
  const data={did:did.buyer,address:j.address,amount:money}
  if(!j.topUpId&&revision){
    // The wallet persists the signed transaction before broadcast. A failed POST
    // may only be retried after checking the original quote against that ledger.
    if(j.transferRequested){
      const {DatabaseSync}=require('node:sqlite')
      const db=new DatabaseSync(path.join(home,'chain.db'),{readOnly:true})
      try {
        const hit=db.prepare("SELECT id FROM team_transfers WHERE ref=? AND purpose='send'").get(j.quoteId)
        check(!hit,'check original payment first')
        log('no recorded transaction for the prior quote')
      }finally{db.close()}
    }
    check((await w.locator('.breakdown b').allInnerTexts()).join(',')==='0.00000000,0.00000000,0.00000000','extension balance')
    check(!await w.locator('.bookings').count(),'reserved')
    const sctx=await context('seller'),s=await login(sctx,'seller')
    const buyer=await api(b,'wallet'),seller=await api(s,'wallet')
    for(const entry of [buyer,seller])check(entry.reserved==='0'&&entry.pending==='0'&&!entry.unresolved.length)
    check(BigInt(buyer.ordinary)>=253885n&&buyer.available==='974506'&&seller.available==='1610000','check QA balances')
    check(await b.locator('#amount').innerText()==='0.00974506'&&await s.locator('#amount').innerText()==='0.0161')
    await sctx.close()
    step='top up extension'
    save({before:{buyer:buyer.available,seller:seller.available}})
    await b.locator('#start-send').click()
    await b.locator('#recipient').fill(j.address)
    await b.locator('#send-amount').fill('0.0025')
    const preview=b.waitForResponse(site+'/api/wallet/quote')
    await b.locator('#check-send').click()
    const q=await (await preview).json()
    check(q.amount===money&&q.address===j.address&&q.fee==='3885'&&q.total==='253885'&&word(q.quoteId),'transfer quote')
    check(!j.quoteId||j.quoteId===q.quoteId,'quote has changed')
    await b.locator('#confirm-send').waitFor()
    const box=await b.locator('#payment-preview').innerText()
    check(box.includes(j.address)&&!box.includes('聪')&&['0.0025','0.00003885','0.00253885'].every(x=>box.includes(x+' 测试币')),'transfer preview')
    await b.screenshot({path:path.join(dir,'team-send-preview.png')})
    save({transferFee:q.fee,quoteId:q.quoteId,transferRequested:true})
    const payment=b.waitForResponse(site+'/api/wallet/send')
    await b.locator('#confirm-send').click()
    const response=await payment,r=await response.json()
    if(!word(r.txId))log('payment response',response.status(),String(r.error||'').slice(0,90))
    check(word(r.txId),'check transfer status')
    save({topUpId:r.txId})
    await b.locator('#tx-id').waitFor()
    check(await b.locator('#tx-id').innerText()===r.txId)
    await b.keyboard.press('Escape')
  }else if(!j.topUpId){
    if(!j.quoteId){
      check(await w.locator('.breakdown b').first().innerText()==='0.00000000')
      const q=await api(b,'wallet/quote',data)
      check(q.amount===money&&q.address===j.address&&q.fee==='3885'&&q.total==='253885'&&word(q.quoteId))
      save({quoteId:q.quoteId,transferFee:q.fee})
    }
    // Same quoteId is an idempotency key enforced by Funds.send.
    const r=await api(b,'wallet/send',{...data,quoteId:j.quoteId})
    check(word(r.txId));save({topUpId:r.txId})
  }
  for(let k=0;k<70;k++){
    const row=(await api(b,'wallet')).history.find(e=>e.txId===j.topUpId)
    if(row?.confirmations>0){
      check(row.amount==='-253885')
      save({topUpHeight:row.height})
      if(j.order)return w
      await click(w,'刷新')
      await w.waitForFunction(()=>document.querySelector('.breakdown b')?.innerText==='0.00250000'&&document.querySelector('footer .live'))
      await w.screenshot({path:path.join(dir,'chrome-received.png')})
      return w
    }
    await pause(9000)
  }
  throw Error('waiting for top-up')
}
async function main(){
  setup()
  if(roundTrip)check(j.completed&&j.accepted&&j.remaining==='0'&&word(j.settlement))
  if(roundTrip?j.returnTransfer?.confirmed:j.completed)return log('already verified')
  const ctx=await context('buyer'),b=await login(ctx,'buyer')
  const w=await extension(ctx,b)
  if(roundTrip)return transferBack(b,w)
  await transaction(ctx,b,w)
}
main().catch(e=>{
  log('stopped',step,e.name,String(e.stack).match(/team-extension.cjs:\d+/g),/^[ a-zA-Z0-9-]{1,60}$/.test(e.message)?e.message:'')
  process.exitCode=1
}).finally(async()=>{for(const c of contexts)await c.close()})

async function transaction(ctx,b,w){
  const csv=Buffer.from('id,amount,batch\n'+Array.from({length:1200},(_,i)=>[i,i*17,j.run.slice(0,8)].join(',')).join('\n'))
  const fingerprint='sha256:'+createHash('sha256').update(csv).digest('hex')
  const card=p=>p.locator('.trade').filter({hasText:j.title})
  const event=(p,type)=>p.waitForResponse(r=>r.url()===site+'/api/community'&&r.request().method()==='POST'&&r.request().postDataJSON().type===type)
  const readState=async()=>{
    const state=await api(b,'community')
    check(state.did===did.buyer&&state.chain.team&&state.chain.isolated===false)
    const listing=state.listings.filter(l=>l.title===j.title&&l.seller===did.seller)
    check(listing.length<=1)
    if(!listing.length){check(!j.listing);return {}}
    const [l]=listing
    check(l.fingerprint===fingerprint&&l.price===price&&l.delivery==='key'&&l.offchain&&(!j.listing||l.id===j.listing))
    if(!j.listing)save({listing:l.id,fingerprint})
    const rows=state.trades.filter(t=>t.listingId===l.id&&t.buyer===did.buyer)
    check(rows.length<=1)
    if(!rows.length){check(!j.order);return {}}
    const [t]=rows
    check(t.seller===did.seller&&t.amount===price&&t.sellerNet===price&&t.commission==='0'&&
      (!j.order||t.id===j.order)&&['fundingFee','lockFee','settleFee'].every(k=>t[k]==='50000'))
    if(!j.order)save({order:t.id})
    if(t.termsTxId){check(!j.funding||j.funding===t.termsTxId);if(!j.funding)save({funding:t.termsTxId})}
    if(t.lockTxId){check(!j.lock||j.lock===t.lockTxId);if(!j.lock)save({lock:t.lockTxId})}
    return t
  }
  const open=async p=>{await p.goto(site+'/');await p.locator('nav [data-id=plaza]').waitFor()}
  const view=async p=>{await open(p);await marketTab(p,'我的交易');await card(p).waitFor()}
  let t=await readState()
  if(!j.funding){
    const s=await login(await context('seller'),'seller')
    await open(s)
    if(!j.listing){
      step='publish'
      await openAssessment(s)
      const field=name=>s.locator('.workspace [name='+name+']')
      await field('kind').selectOption('file')
      await field('files').setInputFiles({name:'r9-chrome.csv',mimeType:'text/csv',buffer:csv})
      await s.locator('.file-info small[title]').waitFor()
      await field('title').fill(j.title)
      await field('description').fill('合成样例，验证独立钱包备款与端到端文件交付')
      await field('price').fill('0.001')
      await click(s,'去社区发布')
      check(await modal(s).locator('[name=price]').inputValue()==='0.001')
      const listing=event(s,'list')
      await click(modal(s),'确认发布')
      const r=await (await listing).json()
      check(r.status==='saved'&&word(r.listingId)&&!r.txId)
      save({listing:r.listingId,fingerprint})
    }
    await open(b)
    if(!j.order){
      step='order'
      await readState()
      check(!j.order)
      await click(b.locator('.grid .card').filter({hasText:j.title}),'发起交易')
      if(revision){
        const box=await modal(b).innerText()
        check(!box.includes('聪')&&['0.001','0.0005','0.0025'].every(x=>box.includes(x+' 测试币')),'order preview')
        check(await modal(b).locator('input[name=price]').inputValue()===price,'order amount')
      }
      const order=event(b,'buy')
      await click(modal(b),'创建订单')
      const r=await (await order).json()
      check(r.status==='ordered'&&/^[a-f0-9]{32}$/.test(r.orderId))
      save({order:r.orderId})
    }
    step='WebRTC'
    t=await readState()
    check(t.status==='ordered'&&!t.fundingPending)
    await view(s);await view(b)
    await click(card(b),'接收数据')
    const receive=modal(b).getByRole('button',{name:'开始接收'})
    await receive.or(modal(b).locator('[data-pay]')).waitFor()
    if(await receive.isVisible()){
      await receive.click()
      await click(card(s),'发送数据')
      await click(modal(s),'连接并发送')
    }
    await modal(b).locator('[data-extension-fund]').waitFor({timeout:90000})
    t=await readState()
    check(t.status==='ordered'&&word(t.termsHash)&&!t.termsTxId)
    save({termsHash:t.termsHash,webRTC:true,bytes:csv.length})
    if(revision){
      const view=await modal(b).innerText()
      check(!view.includes('聪')&&view.includes('本单含费总支出 0.0025 测试币'),'verified order')
    }
    await b.screenshot({path:path.join(dir,'chrome-checkout.png')})
    step='extension quote'
    const wallet=await api(b,'wallet')
    const quote=action(b,'extensionQuote')
    await modal(b).locator('[data-extension-fund]').click()
    const r=await (await quote).json()
    if(r.error)log('quote refused',r.error.slice(0,90))
    check(r.proposal?.termsHash===t.termsHash&&r.proposal.orderId===t.id&&r.proposal.marketAddress===wallet.marketAddress)
    const next=ctx.waitForEvent('page')
    await modal(b).locator('[data-extension-approve]').click()
    step='Chrome approval'
    const approval=await next
    await approval.waitForURL(ext+'fund.html#*')
    await approval.locator('#suffix').waitFor()
    for(const [k,v] of Object.entries({order:t.id,buyer:did.buyer,from:j.address,to:wallet.marketAddress,terms:t.termsHash}))
      check(await approval.locator('#'+k).innerText()===v,k)
    for(const [k,v] of Object.entries({price:'0.00100000',fundingFee:'0.00050000',lockFee:'0.00050000',settleFee:'0.00050000',
      deposit:'0.00200000',total:'0.00250000',change:'0.00000000',confirmAmount:'0.00250000'}))
      check(await approval.locator('#'+k).textContent()===v+' 测试币',k)
    await approval.screenshot({path:path.join(dir,'chrome-approval.png'),fullPage:true})
    await approval.locator('#suffix').fill(wallet.marketAddress.slice(-6))
    await approval.locator('#consent').check()
    await approval.locator('#password').fill(secret)
    await approval.locator('#review').click()
    const submit=action(b,'extensionFund')
    step='submit signed deposit'
    if(revision){
      check(!j.fundingRequested,'check original funding first')
      save({fundingRequested:true})
    }
    await approval.locator('#approve').click()
    const receipt=await (await submit).json()
    if(receipt.error)log('deposit refused',receipt.error.slice(0,90))
    check(receipt.status==='fundingPending'&&word(receipt.txId))
    save({funding:receipt.txId})
    await modal(b).getByText(/正在等待备款确认/).waitFor()
    await b.screenshot({path:path.join(dir,'chrome-submitted.png')})
    await s.context().close()
  }
  step='funding confirmation'
  for(let k=0;k<80;k++){
    t=await readState()
    if(t.status!=='ordered')break
    check(t.fundingPending&&t.termsTxId===j.funding)
    const row=(await api(b,'wallet')).history.find(e=>e.txId===j.funding)
    if(row?.confirmations>0){
      check(row.amount==='200000')
      save({fundingHeight:row.height})
      step='lock'
      await view(b)
      await click(card(b),'继续锁款')
      await modal(b).getByRole('button',{name:'确认锁款',exact:true}).waitFor()
      if(revision){
        check(!j.lockRequested,'check original lock first')
        check((await modal(b).innerText()).includes('本单含费总支出 0.0025 测试币'),'lock preview')
        save({lockRequested:true})
      }
      const [lock]=await Promise.all([action(b,'lock'),click(modal(b),'确认锁款')])
      const receipt=await lock.json()
      if(receipt.error)log('lock rejected',lock.status(),receipt.error.slice(0,90))
      check(receipt.status==='pending'&&word(receipt.txId))
      save({lock:receipt.txId})
      break
    }
    await pause(10000)
  }
  step='settlement'
  let previous
  for(let k=0;k<180;k++){
    t=await readState()
    if(t.status!==previous){log('trade',t.status,t.lockHeight);previous=t.status}
    if(t.status==='confirmed')break
    check(['pending','locked','unknown','claimPending'].includes(t.status))
    await pause(11000)
  }
  check(t.status==='confirmed'&&word(t.txId)&&t.height>=t.lockHeight+6&&t.termsTxId===j.funding&&j.lock===t.lockTxId)
  save({lockHeight:t.lockHeight,height:t.height,settlement:t.txId})
  step='verify original'
  await view(b)
  await click(card(b),t.delivered?'下载数据':'核验原件')
  const download=b.waitForEvent('download')
  await modal(b).getByText('保存到本机').click()
  check(fs.readFileSync(await (await download).path()).equals(csv),'original differs')
  check((await readState()).delivered)
  await b.screenshot({path:path.join(dir,'chrome-delivery.png')})
  await w.reload()
  await w.locator('input[name=pass]').fill(secret)
  await click(w,'解锁')
  await w.locator('footer .live').waitFor()
  check(await w.locator('.breakdown b').first().innerText()==='0.00000000')
  await w.screenshot({path:path.join(dir,'chrome-settled.png')})
  if(revision){
    const s=await login(await context('seller'),'seller')
    const buyer=await api(b,'wallet'),seller=await api(s,'wallet')
    check(BigInt(j.before.buyer)-BigInt(buyer.available)===253885n&&BigInt(seller.available)-BigInt(j.before.seller)===100000n,'wallet deltas')
    for(const entry of [buyer,seller])check(entry.reserved==='0'&&entry.pending==='0'&&!entry.unresolved.length)
    check(seller.history.some(x=>x.txId===t.txId&&x.amount===price&&x.confirmations>0),'seller receipt')
    save({after:{buyer:buyer.available,seller:seller.available}})
  }
  save({accepted:true,remaining:'0',completed:new Date().toISOString()})
}

// Optional second pass with the final extension. Fund exactly one 10,000 sat transfer back to seller.
// Never sign again after a lost response or other uncertain submission.
async function transferBack(b,w){
  const data={did:did.buyer,address:j.address,amount:'13839'},seller=read('profiles').seller.address
  const flow=j.returnTransfer||{amount:10000,fee:3839}
  const keep=changes=>{Object.assign(flow,changes);save({returnTransfer:flow})}
  step='extension return prepare'
  check(flow.amount===10000&&flow.fee===3839)
  if(!flow.deposit){
    if(!flow.quoteId){
      check(await w.locator('.breakdown b').first().innerText()==='0.00000000')
      const q=await api(b,'wallet/quote',data)
      check(q.amount===data.amount&&q.address===j.address&&q.fee==='3885'&&q.total==='17724'&&word(q.quoteId))
      keep({quoteId:q.quoteId})
    }
    const r=await api(b,'wallet/send',{...data,quoteId:flow.quoteId})
    check(word(r.txId));keep({deposit:r.txId})
  }
  async function confirmed(p,id,amount){
    for(let r=0;r<70;r++){
      const row=(await api(p,'wallet')).history.find(x=>x.txId===id)
      if(row?.confirmations>0){check(row.amount===amount);return row.height}
      await pause(12000)
    }
    throw Error('pending')
  }
  if(!flow.depositHeight)keep({depositHeight:await confirmed(b,flow.deposit,'-17724')})
  const s=await login(await context('seller'),'seller')
  await s.locator('#show-address').click()
  check(await s.locator('#address').innerText()===seller)
  step='extension return sign'
  if(!flow.withdrawal){
    check(!flow.requested,'verify original transfer first')
    await click(w,'刷新')
    await w.waitForFunction(()=>document.querySelector('.breakdown b')?.innerText==='0.00013839'&&document.querySelector('footer .live'))
    await click(w,'转账')
    await w.locator('textarea').fill(seller)
    await w.locator('input[inputmode=decimal]').fill('0.0001')
    await click(w,'核对转账')
    await w.getByRole('button',{name:'确认签名并发送'}).waitFor()
    check(await w.locator('.panel code').innerText()===seller)
    for (const [k,v] of [['手续费',flow.fee],['找零回本钱包',0],['总支出',13839]])
      check(await w.locator('.row').filter({hasText:k}).locator('strong').innerText()===(v/1e8).toFixed(8)+' 测试币')
    await w.screenshot({path:path.join(dir,'chrome-return.png'),fullPage:true})
    keep({requested:true})
    await click(w,'确认签名并发送')
    await w.getByRole('button',{name:'返回钱包'}).waitFor()
    const withdrawal=await w.locator('.panel code').innerText()
    check(word(withdrawal))
    keep({withdrawal})
    await click(w,'返回钱包')
  }
  step='extension return confirm'
  const height=await confirmed(s,flow.withdrawal,'10000')
  await click(w,'刷新')
  await w.waitForFunction(()=>document.querySelector('.breakdown b')?.innerText==='0.00000000'&&document.querySelector('footer .live'))
  await w.screenshot({path:path.join(dir,'chrome-return-confirmed.png'),fullPage:true})
  keep({height,confirmed:true})
}
