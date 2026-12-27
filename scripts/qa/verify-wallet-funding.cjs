// Browser routes are all intercepted. The RPC oracle uses a disposable offline chain.
'use strict';
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {randomBytes}=require('node:crypto'),{spawn}=require('node:child_process');
const {createInterface}=require('node:readline');
const {chromium}=require('playwright');
const root=path.resolve(__dirname,'../..'),extension=path.join(root,'wallet/dist');
const chrome=process.env.WALLET_QA_CHROME||path.join(root,'.stage/r5-browsers/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
const id='ihpkbjialaeinjjmineoaipgfkjbgall',origin='chrome-extension://'+id+'/',site='http://127.0.0.1:4197/';
const check=ok=>{if(!ok)throw Error('invariant')};
let step='启动',ctx,reads=0,blocked=0,kind='ok',snapshot,approval;
async function run(){
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'wallet-qa-funding-'));
  const proc=spawn(path.join(root,'.runtime/wallet-python/bin/python'),['-IB',path.join(__dirname,'verify-wallet-funding.py')],{
    env:{PATH:process.env.PATH,HOME:temp,TMPDIR:temp,XCHAIN_OPENSSL_LIB:path.join(root,'.runtime/lib/libcrypto.3.dylib')},
    stdio:['pipe','pipe','ignore']});
  const lines=createInterface({input:proc.stdout})[Symbol.asyncIterator]();
  const done=new Promise(resolve=>proc.on('close',resolve));
  async function rpc(q){proc.stdin.write(JSON.stringify(q)+'\n');const data=await lines.next();check(!data.done);return JSON.parse(data.value)}
  try{
    ctx=await chromium.launchPersistentContext(path.join(temp,'profile'),{
      executablePath:chrome,headless:true,acceptDownloads:false,viewport:{width:1050,height:830},
      ignoreDefaultArgs:['--disable-extensions'],args:['--load-extension='+extension,'--disable-extensions-except='+extension,
        '--disable-background-networking','--disable-sync','--disable-component-update','--no-first-run',
        '--host-resolver-rules=MAP * ~NOTFOUND','--proxy-server=http://127.0.0.1:1']});
    ctx.setDefaultTimeout(25000);
    let held,ordinary=0;
    await ctx.route(/^https?:\/\//,async r=>{
      const req=r.request(),u=new URL(req.url());
      if(req.method()==='GET'&&u.origin==='http://127.0.0.1:4197'&&req.resourceType()==='document'){
        return r.fulfill({contentType:'text/html',body:'<title>Offline market</title>'});
      }
      if(held&&req.method()==='POST'&&u.href==='http://127.0.0.1:24961/v1/preflight'){
        const result=await rpc({op:'ordinary',ordinary:req.postDataJSON().raw,funding:held.raw});
        check(result.txId!==held.txId && ++ordinary===1);
        // Explicitly stop after a successful node preflight. No second payment.
        return r.fulfill({status:409,json:{detail:'测试完成，未广播普通转账'}});
      }
      if(req.method()==='GET'&&u.origin==='http://127.0.0.1:24961'&&u.pathname.startsWith('/v1/wallet/')){
        if(!snapshot)return r.abort();
        check(decodeURIComponent(u.pathname)==='/v1/wallet/'+snapshot.address);
        const v=structuredClone(snapshot);
        if(kind==='anchor')v.teamAnchor='0'.repeat(64);
        if(kind==='coin')v.utxos[0].script='00';
        if(kind==='dust'){v.utxos=v.utxos.slice(0,1);v.utxos[0].amount=v.available=1150001}
        if(kind==='duplicate')v.utxos[0]=v.utxos[1];
        if(kind==='fee')v.feePerKb=100000;
        reads++;
        return r.fulfill({json:v});
      }
      blocked++;return r.abort();
    });
    const sw=ctx.serviceWorkers()[0]||await ctx.waitForEvent('serviceworker',{timeout:25000});
    check(sw.url()===origin+'worker.js');
    const w=await ctx.newPage();
    await w.goto(origin+'index.html');
    for(const p of ctx.pages())if(p!==w)await p.close();
    const click=async(p,s)=>{
      try {await p.getByRole('button',{name:s,exact:true}).click()}
      catch(error) {
        const message=await p.locator('[role=alert]').first().textContent({timeout:500}).catch(()=>'');
        const cause=['不足','预留','待核','输入','费用','地址','钱包','核对','确认'].find(k=>message.includes(k));
        console.log('按钮未完成',s,cause||'未提示');
        throw error;
      }
    };
    await click(w,'创建钱包');
    const password=randomBytes(18).toString('base64url');
    for(const name of ['pass','repeat'])await w.locator('[name='+name+']').fill(password);
    await click(w,'创建并加密');
    const sender=await w.locator('code').innerText();
    step='等待新建隔离节点上五笔奖励成熟';
    const initial=await rpc({op:'setup',sender});
    snapshot=initial.snapshot;
    const {proposal}=initial;
    check(proposal.price==='15000000000'&&proposal.marketAddress===initial.target);
    console.log('PASS 真实隔离链卖家签名挂单、买家下单、封装托管凭据、核验并取得社区备款条款');
    const m=await ctx.newPage();
    await m.goto(site+'#trades');
    const send=(msg)=>m.evaluate(({id,msg})=>new Promise(resolve=>{
      chrome.runtime.sendMessage(id,msg,value=>{void chrome.runtime.lastError;resolve(value??null)})
    }),{id,msg});
    step='来源及订单字段检查';
    check((await send({action:'web3ai.capabilities'}))?.funding===1);
    const ask=p=>send({action:'web3ai.fund',proposal:p});
    for(const extra of [{version:0},{price:'01'},{price:'3826'},{fundingFee:'49999'},{raw:'00'},{digest:'0'.repeat(64)},{marketAddress:sender},{orderId:'x'},{network:'xcpriv'}])check(!await ask({...proposal,...extra}));
    console.log('PASS 只接受指定版本与字段，拒绝外部交易、签名摘要、错误网络、无效地址及异常费用');
    const start=async p=>{
      const opening=ctx.waitForEvent('page');
      const result=ask(p).catch(()=>null);
      approval=await opening;
      await approval.waitForURL(u=>u.href.startsWith(origin+'fund.html#'));
      return {result};
    };
    for(const [bad,notice] of [['anchor','网络或区块'],['coin','输入重复'],['duplicate','输入重复'],['dust','找零低于'],['fee','网络要求']]){
      kind=bad;step='拒绝场景 '+kind;
      const {result}=await start({...proposal,price:'1000000'});
      await approval.locator('#status').filter({hasText:notice}).waitFor();
      check(!await approval.locator('#approve').isVisible());
      await approval.locator('#cancel').click();
      check(!await result);
    }
    console.log('PASS 拒绝团队锚点不符、非本人或重复输入、过小找零、最低手续费不足');
    kind='ok';
    const approve=async (old)=>{
      step=old?'补交原加密签名':'明确核对并双重确认';
      const {result}=await start(proposal);
      await approval.locator('#suffix').waitFor();
      check(!await ask(proposal));
      check(await approval.locator('#to').textContent()===initial.target);
      check(await approval.locator('#terms').textContent()===proposal.termsHash);
      check(await approval.locator('#order').textContent()===proposal.orderId);
      for(const [k,v] of Object.entries({price:'150.00000000',fundingFee:'0.00050000',
        lockFee:'0.00050000',settleFee:'0.00050000',deposit:'150.00100000',
        total:'150.00150000',change:'49.99850000',confirmAmount:'150.00150000'}))
        check(await approval.locator('#'+k).textContent()===v+' 测试币');
      check(!(await approval.locator('body').textContent()).includes('聪'));
      check((await approval.locator('.notice').textContent()).includes('不会自动退回'));
      const enter=async pass=>{
        await approval.locator('#suffix').fill(initial.target.slice(-6));
        await approval.locator('#password').fill(pass);
        await approval.locator('#consent').check();
        await approval.locator('#review').click();
        await approval.locator('#approve').click();
      };
      if(!old){
        await approval.locator('#review').click();
        check(!await approval.locator('#approve').isVisible());
        await enter(password+'x');
        await approval.locator('#status').filter({hasText:'密码错误'}).waitFor();
      }
      await enter(password);
      const signed=await Promise.race([result,new Promise((_,reject)=>{const t=setTimeout(()=>reject(Error('timeout')),12000);t.unref()})]);
      check(signed&&Object.keys(signed).sort().join(',')==='raw,txId');
      return signed;
    };
    const signed=await approve(false);
    check(await w.evaluate(async()=>{const local=await chrome.storage.local.get(null);const rec=local[Object.keys(local).find(k=>k.startsWith('web3ai.fund.'))];return !!rec.encrypted.sealed.ciphertext && !('raw' in rec)&&!('raw' in rec.encrypted)&&!local.communityPending}));
    console.log('PASS 精确核对金额及地址，拦截重入和错误密码，双重确认后仅交付 raw 和 txId，备份签字节已加密');
    for(const [extra,notice] of [
      [{termsHash:'ad'.repeat(32)},'其他授权记录'],
      [{price:'14999999999'},'其他授权记录'],
      [{orderId:'cd'.repeat(16)},'已排除其他订单的预留输入'],
    ]){
      step='拒绝篡改和并发 '+notice;
      const {result}=await start({...proposal,...extra});
      await approval.locator('#status').filter({hasText:notice}).waitFor();
      check(!await approval.locator('#approve').isVisible());
      await approval.locator('#cancel').click();
      check(!await result);
    }
    console.log('PASS 拒绝同订单修改成交摘要或金额，其他订单不得重复使用预留输入');
    step='模拟断联后重启钱包及兼容旧版待核查交易';
    await w.evaluate(txid=>chrome.storage.local.set({communityPending:txid}),signed.txId);
    await w.reload();
    await w.locator('[name=pass]').fill(password);
    await click(w,'解锁');
    const heldCheck=async()=>{
      await w.locator('summary').filter({hasText:'预留 200.00000000 测试币'}).waitFor();
      check(await w.locator('.breakdown b').first().innerText()==='50.00000000');
      check(await w.locator('.amount strong').innerText()==='250.00000000');
      check(await w.getByRole('button',{name:'转账',exact:true}).isEnabled());
    };
    await heldCheck();
    await w.locator('summary').click();
    check((await w.locator('.bookings').innerText()).includes(signed.txId));
    check((await w.locator('.bookings').innerText()).includes(proposal.orderId));
    check((await w.locator('.bookings').innerText()).includes('重新授权交付原签名'));
    step='模拟新订单选取剩余可用输入';
    {
      const other=await start({...proposal,price:'1000000',orderId:'cd'.repeat(16)});
      await approval.locator('#suffix').waitFor();
      check((await approval.locator('#count').innerText()).startsWith('1 '));
      await approval.locator('#cancel').click();
      check(!await other.result);
    }
    console.log('PASS 备款未交付时重启扩展，兼容旧版记录，5 笔共 250 中仅预留 4 笔共 200，剩余 50 可用于其他订单');
    step='模拟旧单待确认，普通转账只使用无关输入';
    let pending={txid:signed.txId,state:'pending',confirmations:0,height:null,
      delta:-15000150000,fee:50000,time:null,to:proposal.marketAddress};
    snapshot.history=[pending];
    await w.bringToFront();
    await click(w,'刷新');
    await w.locator('.bookings .row').filter({hasText:'待确认'}).waitFor();
    await heldCheck();
    await click(w,'转账');
    await w.locator('textarea').fill(initial.recipient);
    await w.locator('input[inputmode=decimal]').fill('51');
    await click(w,'核对转账');
    await w.locator('[role=alert]').filter({hasText:'可用余额不足'}).waitFor();
    await w.locator('input[inputmode=decimal]').fill('0.01');
    await click(w,'核对转账');
    held=signed;
    await click(w,'确认签名并发送');
    await w.locator('[role=alert]').filter({hasText:'未广播普通转账'}).waitFor();
    check(ordinary===1&&!blocked);
    held=undefined;
    snapshot.history=[];
    console.log('PASS 拦截超出未预留余额的普通转账，0.01 普通转账只签剩余第 5 笔输入，真实节点预检通过后主动停止，未广播');
    const result=await approve(true);
    check(result.raw===signed.raw&&result.txId===signed.txId);
    console.log('PASS 同订单重新授权仅交付相同字节和交易编号');
    step='SDK 及真实隔离节点验签';
    const proof=await rpc({op:'verify',result});
    check(proof.height>200&&proof.settled===proof.height+7&&proof.size===15283&&reads>0&&!blocked);
    console.log('PASS Python SDK 验证 4 个输入签名、拒绝 0.00000001 测试币篡改，P2SH32 金额、原址找零、XCAI 成交摘要和 0.00050000 测试币手续费一致，备款页仅 GET。隔离节点预检、社区原文广播、重复提交去重通过，备款高度',proof.height);
    console.log('PASS 买家市场账户以同笔备款锁款，6 确认后领取，卖家到账 150，三笔费用合计 0.0015，原址找零 49.9985。买家核对秘密并签收、节点全链校验通过，结算高度',proof.settled);
    step='确认后解除扩展待核状态';
    const coin={...snapshot.utxos[0],txid:result.txId,vout:1,amount:proof.change};
    const before=snapshot;
    snapshot={...snapshot,height:2073+proof.settled,tip:proof.tip,
      available:proof.change+proof.unused.amount,utxos:[coin,proof.unused],
      history:[{...pending,state:'confirmed',confirmations:8,height:2073+proof.height}]};
    await w.bringToFront();
    await w.reload();
    await w.locator('[name=pass]').fill(password);
    await click(w,'解锁');
    await w.locator('.breakdown b').first().filter({hasText:'99.99850000'}).waitFor();
    check(!await w.locator('summary').count());
    check(!blocked);
    console.log('PASS 备款确认后待核提示消失，找零与其他输入合计可用余额 99.9985');
    step='模拟撤块后原输入重现';
    snapshot={...before,history:[{...pending,state:'detached'}]};
    await click(w,'刷新');
    await heldCheck();
    check(!blocked);
    console.log('PASS 模拟撤块恢复原输入后仍禁止复用，其他输入仍可支付');
  }catch(err){
    if(approval&&!approval.isClosed()) {
      const state=await approval.locator('#status').textContent({timeout:700}).catch(()=>'');
      const labels=['密码错误','输入重复','付款输入发生变化','其他授权','无有效','无法核验','浏览器','过期','原签名','钱包','正在'];
      console.log('Approval state',labels.find(k=>state.includes(k))||'unavailable');
    }
    throw err;
  }finally{
    if(ctx)await ctx.close();
    proc.stdin.end();
    const code=await done;
    await fs.rm(temp,{recursive:true,force:true,maxRetries:4});
    if(code!==0)console.error('SDK fixture failed');
  }
}
run().catch(error=>{console.error('FAIL',step,error.name,error.stack.match(/verify-wallet-funding.cjs:(\d+)/)?.[1]);process.exitCode=1});
