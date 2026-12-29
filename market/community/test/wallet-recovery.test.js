import test from 'node:test';
import assert from 'node:assert/strict';
import { withPurchase, recoveryFile } from '../src/wallet-recovery.js';

const buyer = '1'.repeat(64), seller = '2'.repeat(64), lock = '3'.repeat(64);
const t = {id:'a'.repeat(32),listingId:'7'.repeat(64),buyer,seller,network:'xctest2',status:'ordered',
  fingerprint:'sha256:'+'f'.repeat(64),license:'use',delivery:'key',mode:'bundle',amount:'100000',
  lockFee:'50000',settleFee:'50000',commission:'0',sellerNet:'100000',proofPolicy:'hkdf-zk-v1',
  digest:'b'.repeat(64),termsHash:'c'.repeat(64)};
const packet = {digest:t.digest,iv:'1'.repeat(24),cipher:new Uint8Array(80)};
const details = {factor:'4'.repeat(64),secretHash:'5'.repeat(64),keyHash:'6'.repeat(64),ext:'txt',
  receiver:'private',secret:'forbidden',key:'forbidden',zk:'forbidden'};
const params = {payment:{secretHash:details.secretHash},termsHash:t.termsHash};
const record = {txid:lock,to:'xctest2/purchase/1',time:10,amount:0,fee:0,sealed:{iv:'A'.repeat(16),ciphertext:'AQID'}};

async function environment(test, mode) {
  const requests = [];
  const state = {did:buyer,chain:{team:true,plugin:true,isolated:false,height:2500},trades:[t]};
  const globals = {location:{origin:'http://127.0.0.1:4178'}, self:globalThis, top:globalThis,
    document:{addEventListener(){}},chrome:{runtime:{async sendMessage(_,req) {
      requests.push(req);
      const ok = {v:1,id:req.id,ok:true};
      if (req.action === 'purchaseSupport') {
        if (mode === 'changed') state.did = seller;
        if (mode === 'legacy') return {...ok,ok:false,error:{code:'INVALID'}};
        return {...ok,result:{purchase:1}};
      }
      assert.equal(req.action,'signLock');
      if (mode === 'refused') return {...ok,ok:false,error:{code:'DENIED',message:'用户拒绝'}};
      return {...ok,result:{signature:'approved'},sealedPurchase:record};
    }}}};
  for (const [key,value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    test.after(()=> before ? Object.defineProperty(globalThis,key,before) : delete globalThis[key]);
  }
  const plugin = await import('../src/plugin-wallet.js?purchase='+mode);
  plugin.useWallet(state);
  const run = () => withPurchase(state,t,{packet,details},false,async()=>{
    const approval = await plugin.approve({id:'prompt',action:'signLock',params},buyer,'lock',t.id);
    assert.deepEqual(approval,{id:'prompt',result:{signature:'approved'}});
    return {txId:lock,status:'pending'};
  });
  return {run,requests};
}

test('购买附件和密封回执仅在扩展消息外层，签名参数与发给社区的回执不包含恢复数据',async test=>{
  const {run,requests} = await environment(test,'current');
  const {notice} = await run();
  assert.match(notice,/凭据已保存在钱包/);
  assert.deepEqual(requests.map(r=>r.action),['purchaseSupport','signLock']);
  assert.deepEqual(requests[1].params,params);
  assert.equal(requests[1].recovery.factor,details.factor);
  assert.doesNotMatch(JSON.stringify(requests),/forbidden|private/);
});
test('旧插件只探测一次能力，不发送因子，锁款签名不重试',async test=>{
  const {run,requests} = await environment(test,'legacy');
  assert.match((await run()).notice,/旧插件/);
  assert.deepEqual(requests.map(r=>r.action),['purchaseSupport','signLock']);
  assert.ok(requests.every(r=>!r.recovery));
});
test('签名拒绝不降级，不会在同单重复签字',async test=>{
  const {run,requests} = await environment(test,'refused');
  await assert.rejects(run(),/用户拒绝/);
  assert.deepEqual(requests.map(r=>r.action),['purchaseSupport','signLock']);
});
test('能力查询时换身份，签名前停止',async test=>{
  const {run,requests} = await environment(test,'changed');
  await assert.rejects(run(),/身份已变化/);
  assert.deepEqual(requests.map(r=>r.action),['purchaseSupport']);
});
test('恢复包只写入白名单元数据，拒绝其他交易和超长凭据',async()=>{
  const file = recoveryFile({...record,factor:'private'},lock,packet.cipher);
  const length = new DataView(await file.slice(0,8).arrayBuffer()).getUint32(4);
  assert.equal(await file.slice(0,4).text(),'XCP1');
  assert.deepEqual(JSON.parse(await file.slice(8,8+length).text()),record);
  assert.equal(file.size,length + 8 + packet.cipher.length);
  assert.throws(()=>recoveryFile(record,buyer,packet.cipher));
  assert.throws(()=>recoveryFile({...record,sealed:{...record.sealed,ciphertext:'a'.repeat(18000)}},lock,packet.cipher));
});
