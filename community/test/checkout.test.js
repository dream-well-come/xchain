import test from 'node:test';
import assert from 'node:assert/strict';
import { walletBuilds } from '../src/wallet-release.js';
import { setImmediate } from 'node:timers/promises';
import { withPurchase, purchaseCheckout } from '../src/wallet-recovery.js';

const h = c => c.repeat(64);
const buyer = h('1'), seller = h('2'), funding = h('3'), lock = h('4');
const packet = {iv:'ab'.repeat(12),digest:h('5'),cipher:new Uint8Array(80)};
const details = {factor:h('6'),keyHash:h('7'),secretHash:h('8'),ext:'txt',
  key:'never-send',secret:'never-send',receiver:'never-send',zk:'never-send'};
const record = {txid:lock,to:'xctest2/purchase/1',time:10,amount:0,fee:0,sealed:{iv:'A'.repeat(16),ciphertext:'AQID'}};
const signedFunding = {raw:'abab',txid:funding};
const signedLock = {publicKey:'01'.repeat(1313),signature:'02'.repeat(2421),digest:h('9')};
const account = n => ({keys:[n,n+1,n+2].map(i=>h(i.toString(16))),delay:720});
const denied = code => ({ok:false,error:{code,message:'钱包拒绝本次请求'}});

// Exercise real purchase and extension bridge code. The mock server supplies each
// approval prompt, then records the JSON receipt in the format used by demo/client.js.
async function fixture(t, hosted = true) {
  const trade = {network:'xctest2',id:'a'.repeat(32),listingId:h('b'),buyer,seller,status:'ordered',
    fingerprint:'sha256:'+h('c'),license:'use',delivery:'key',mode:'bundle',amount:'100000',
    fundingFee:'50000',lockFee:'50000',settleFee:'50000',commission:'0',sellerNet:'100000',
    proofPolicy:'hkdf-zk-v1',digest:packet.digest,termsHash:h('d')};
  const state = {did:buyer,chain:{team:true,plugin:true,isolated:false,walletAccount:'buyer',height:3200},trades:[trade]};
  const snapshot = structuredClone(state), funded = snapshot.trades[0];
  Object.assign(funded,{fundingPending:true,termsTxId:funding,fundingHeight:3200});
  const payment = {claimant:h('e'),refundKey:h('f'),refundAccount:account(1),sellerAccount:account(4),
    amount:100000,fee:50000,secretHash:details.secretHash,wait:6,margin:36};
  const plan = {orderId:trade.id,buyer,seller,termsHash:trade.termsHash,payment};
  const fund = {id:'fund',action:'fundOrder',params:{amount:200000,termsHash:trade.termsHash},lockPlan:plan};
  const sign = {id:'lock',action:'signLock',params:{raw:'ab',prevout:{amount:200000,script:'cd'},
    termsHash:trade.termsHash,payment:{...structuredClone(payment),block:3201}}};
  const requests = [], posts = [], stages = [], reads = [], controller = new AbortController();
  const m = {requests,posts,stages,reads,controller,state,snapshot,funded,plan,fund,sign,
    ends:Date.now()+120000, receipt:{status:'fundingPending',txId:funding},
    poll:async()=>snapshot, actions:()=>requests.map(x=>x.action)};
  const progress = {signal:controller.signal,poll:signal=>m.poll(signal),show:step=>stages.push(step)};
  async function sendMessage(_,req) {
    requests.push(structuredClone(req));
    const reply = {v:1,id:req.id,ok:true};
    const override = await m.reply?.(req);
    if (override) return {...reply,...override};
    switch (req.action) {
      case 'checkoutSupport': return {...reply,result:{checkout:1}};
      case 'purchaseSupport': return {...reply,result:{purchase:1}};
      case 'fundOrder': return {...reply,result:signedFunding,...(req.lockPlan ? {checkout:{id:req.id,ends:m.ends}} : {})};
      case 'checkoutStatus': return {...reply,result:{waiting:true,ends:m.ends}};
      case 'cancelCheckout': return {...reply,result:{waiting:false,ends:m.ends}};
      case 'signLock': return {...reply,result:signedLock,sealedPurchase:record};
      default: assert.fail(req.action);
    }
  }
  const location = new URL(hosted ? 'https://market.example.org' : 'http://127.0.0.1:4178');
  const globals = {location,self:globalThis,top:globalThis,
    document:{hidden:true,addEventListener(){}},chrome:{runtime:{sendMessage}},
    async fetch(path,options) {
      reads.push({path,options});
      return Response.json({mode:'xctest2',height:3201});
    }};
  for (const [key,value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>before ? Object.defineProperty(globalThis,key,before) : delete globalThis[key]);
  }
  const {configureSeedWallet,useWallet,approve} = await import('../src/plugin-wallet.js?checkout='+crypto.randomUUID());
  if (hosted) configureSeedWallet({origin:location.origin,wallet:{...walletBuilds.team,sha256:'1'.repeat(64)}});
  useWallet(state);
  document.hidden = false;
  m.approve = prompt => approve(prompt,buyer,'lock',trade.id);
  const submit = async () => {
    const prompt = posts.length || trade.fundingPending ? m.sign : m.fund;
    const approval = await m.approve(prompt);
    controller.signal.throwIfAborted();
    posts.push(JSON.parse(JSON.stringify({action:'lock',tradeId:trade.id,actor:buyer,_approval:approval})));
    return prompt === m.fund ? m.receipt : {status:'pending',txId:lock};
  };
  m.run = () => withPurchase(state,trade,{packet,details},false,submit,progress);
  t.after(()=>{
    assert.equal(purchaseCheckout(trade.id,buyer),undefined);
    assert.doesNotMatch(JSON.stringify(requests),/never-send/);
    const wire = JSON.stringify([posts,reads]);
    assert.doesNotMatch(wire,/recovery|factor|keyHash|sealed|ciphertext|checkoutId|lockPlan|never-send/);
    for (const value of [details.factor,details.keyHash,packet.iv]) assert.ok(!wire.includes(value));
    for (const {path,options} of reads) {
      assert.equal(path,'/api/chain-status');
      assert.equal(options.body,undefined);
    }
  });
  return m;
}

for (const hosted of [true,false]) test((hosted ? 'HTTPS' : '4178') + ' 原备款未入块只轮询，入块后同一授权锁款一次。恢复资料只交给插件', async t=>{
  const m = await fixture(t, hosted);
  t.mock.timers.enable({apis:['setTimeout']});
  m.funded.fundingHeight = 0;
  const running = m.run();
  await setImmediate();
  assert.deepEqual(m.actions(),['checkoutSupport','fundOrder','checkoutStatus']);
  await assert.rejects(m.run());
  await assert.rejects(m.approve(m.fund));
  await assert.rejects(m.approve(m.sign));
  assert.equal(m.posts.length,1);
  m.funded.fundingHeight = 3200;
  t.mock.timers.tick(2500);
  const {result,notice} = await running;
  assert.deepEqual(result,{status:'pending',txId:lock});
  assert.match(notice,/凭据已保存在钱包/);
  assert.deepEqual(m.actions(),['checkoutSupport','fundOrder','checkoutStatus','checkoutStatus','signLock']);
  const [,first,poll,again,last] = m.requests;
  assert.deepEqual(first.lockPlan,m.plan);
  assert.equal(first.recovery.factor,details.factor);
  assert.deepEqual(first.params,m.fund.params);
  for (const read of [poll,again]) assert.deepEqual(read.params,{checkoutId:first.id});
  assert.equal(last.checkoutId,first.id);
  assert.notEqual(last.id,first.id);
  assert.deepEqual(last.params,m.sign.params);
  assert.ok(!last.lockPlan && !last.recovery);
  assert.deepEqual(m.posts.map(p=>p._approval),[{id:'fund',result:signedFunding},{id:'lock',result:signedLock}]);
  assert.deepEqual([...new Set(m.stages)],[1,2,3]);
});

for (const legacy of [denied('INVALID'),{result:{checkout:0}}]) {
  test('不支持合并确认的插件分开备款和锁款，备款不携带恢复资料 ' + (legacy.ok === false ? '旧版' : '能力关闭'),async t=>{
    const m = await fixture(t);
    m.reply = req => req.action === 'checkoutSupport' && legacy;
    assert.equal((await m.run()).result.status,'fundingPending');
    assert.deepEqual(m.actions(),['checkoutSupport','fundOrder']);
    assert.ok(!m.requests[1].recovery && !m.requests[1].lockPlan);
    Object.assign(m.state.trades[0],m.funded);
    assert.equal((await m.run()).result.txId,lock);
    assert.deepEqual(m.actions(),['checkoutSupport','fundOrder','purchaseSupport','signLock']);
    assert.ok(m.requests[3].recovery && !m.requests[3].checkoutId);
  });
}

for (const [name,change] of Object.entries({
  '订单编号':m=>m.plan.orderId='b'.repeat(32), '卖家':m=>m.plan.seller=h('a'),
  '签单摘要':m=>m.plan.termsHash=h('e'), '本金':m=>m.plan.payment.amount++,
  '费用':m=>m.plan.payment.fee++, '备款总额':m=>m.fund.params.amount++,
  '秘密承诺':m=>m.plan.payment.secretHash=h('a'),
})) test('确认前'+name+'不符，不能备款',async t=>{
  const m = await fixture(t);
  change(m);
  await assert.rejects(m.run(),/收款条件/);
  assert.deepEqual(m.actions(),[]);
  assert.equal(m.posts.length,0);
});

for (const [name,change] of Object.entries({
  '买家改变':m=>m.snapshot.did=seller, '钱包已断开':m=>m.snapshot.chain.walletAccount=null,
  '原单取消':m=>m.funded.status='failed', '卖家换钥':m=>m.funded.accountNotice='已换钥',
  '条款变化':m=>m.funded.termsHash=h('e'), '文件变化':m=>m.funded.digest=h('e'),
  '金额变化':m=>Object.assign(m.funded,{amount:'100001',sellerNet:'100001'}),
  '备款费变化':m=>m.funded.fundingFee='50001', '错误交易号':m=>m.funded.termsTxId=h('e'),
  '交易已撤回':m=>m.funded.fundingPending=false, '负高度':m=>m.funded.fundingHeight=-1,
  '未到达的高度':m=>m.funded.fundingHeight=3201, '错误回执':m=>m.receipt.txId=h('e'),
  '授权窗口关闭':m=>m.reply=r=>r.action==='checkoutStatus' && {result:{waiting:false,ends:m.ends}},
  '授权期限被延长':m=>m.reply=r=>r.action==='checkoutStatus' && {result:{waiting:true,ends:m.ends+1}},
  '重复备款请求':m=>m.sign=m.fund, '错误锁款摘要':m=>m.sign.params.termsHash=h('e'),
})) test('等待备款时'+name+'，停止续签并取消原授权',async t=>{
  const m = await fixture(t);
  change(m);
  await assert.rejects(m.run(),/核对|不一致|已停止/);
  assert.equal(m.posts.length,1);
  assert.equal(m.actions().filter(x=>x==='fundOrder').length,1);
  assert.ok(!m.actions().includes('signLock'));
  assert.equal(m.actions().at(-1),'cancelCheckout');
  assert.equal(m.requests.at(-1).params.checkoutId,m.requests[1].id);
});

test('能力查询期间更换身份，停止备款',async t=>{
  const m = await fixture(t);
  m.reply = req=>{ if (req.action==='checkoutSupport') m.state.did=seller; };
  await assert.rejects(m.run(),/身份已变化/);
  assert.deepEqual(m.actions(),['checkoutSupport']);
});

test('等待期间关闭社区对话框，迟到的确认不能继续锁款',async t=>{
  const m = await fixture(t);
  m.poll = async signal=>{
    m.controller.abort();
    assert.ok(signal.aborted);
    return m.snapshot;
  };
  await assert.rejects(m.run());
  assert.equal(m.actions().filter(x=>x==='cancelCheckout').length,1);
  assert.ok(!m.actions().includes('signLock'));
  assert.equal(m.posts.length,1);
});

for (const action of ['fundOrder','signLock']) {
  test(action+' 回执夹带恢复资料，禁止提交至社区',async t=>{
    const m = await fixture(t);
    m.reply = req=>req.action===action && {
      checkout:{id:req.id,ends:m.ends},
      result:{...(action==='fundOrder' ? signedFunding : signedLock),recovery:{factor:details.factor}},
    };
    await assert.rejects(m.run(),/回执字段/);
    assert.equal(m.posts.length,action==='signLock' ? 1 : 0);
    assert.equal(m.actions().at(-1),'cancelCheckout');
  });
}

for (const [name,change] of Object.entries({
  '钱包回错请求编号':res=>res.checkout.id='0'.repeat(32),
  '钱包返回空交易号':res=>res.result.txid=h('0'),
  '钱包超出授权窗口':res=>res.checkout.ends=Date.now()+300000,
  '钱包返回已过期授权':res=>res.checkout.ends=Date.now()-1,
})) test(name+'，不得提交备款',async t=>{
  const m = await fixture(t);
  m.reply = req=>{
    if (req.action!=='fundOrder') return;
    const res = {result:{...signedFunding},checkout:{id:req.id,ends:m.ends}};
    change(res);
    return res;
  };
  await assert.rejects(m.run(),/授权与备款不符/);
  assert.equal(m.posts.length,0);
  assert.deepEqual(m.actions(),['checkoutSupport','fundOrder','cancelCheckout']);
});

test('确认到达时恰好过期，不续期或继续签字',async t=>{
  const m = await fixture(t);
  t.mock.timers.enable({apis:['Date'],now:m.ends-1});
  m.poll = async()=>{ t.mock.timers.tick(1); return m.snapshot; };
  await assert.rejects(m.run(),/到期/);
  assert.deepEqual(m.actions(),['checkoutSupport','fundOrder','checkoutStatus','cancelCheckout']);
});

for (const [action,code] of [['checkoutSupport','DENIED'],['fundOrder','DENIED'],['signLock','DENIED'],['signLock','NETWORK']]) {
  test(action+' 返回 '+code+'，不得降级或重放已请求的签名',async t=>{
    const m = await fixture(t);
    m.reply = req=>req.action===action && denied(code);
    await assert.rejects(m.run(),code==='NETWORK' ? /原锁款.*3201/ : /钱包拒绝/);
    assert.equal(m.actions().filter(x=>x===action).length,1);
    assert.equal(m.posts.length,action==='signLock' ? 1 : 0);
    assert.equal(m.reads.length,code==='NETWORK' ? 1 : 0);
    assert.ok(!m.actions().includes('purchaseSupport'));
  });
}
