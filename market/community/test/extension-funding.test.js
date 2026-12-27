import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchesProposal, fundingProposal, fundWithExtension, canFund } from '../src/extension-funding.js';
import { extensionId } from '../src/wallet-release.js';

const marketAddress='xctesttwo:pve6cgvhvvhz60lfwqwkw9nzv89nrhrphgw6avhs0fw6quna4rx06yvtsahs7';
const trade={id:'1'.repeat(32),seller:'a'.repeat(64),buyer:'b'.repeat(64),listingId:'c'.repeat(64),
  amount:'100000',status:'ordered',fundingFee:'50000',lockFee:'50000',settleFee:'50000',termsHash:'d'.repeat(64)};
const {buyer,termsHash,fundingFee,lockFee,settleFee}=trade;
const p={orderId:trade.id,network:'xctest2',price:trade.amount,version:1,marketAddress,
  buyer,termsHash,fundingFee,lockFee,settleFee};
const wallet={did:buyer,mode:'team',network:'xctest2',connected:true,marketAddress};
const service=(patch={},chain={team:true,isolated:false})=>({read:async()=>({chain,did:buyer,trades:[{...trade,...patch}]})});
const signal=new AbortController().signal;
function set(t,values) {
  for (const [k,v] of Object.entries(values)) {
    const old=Object.getOwnPropertyDescriptor(globalThis,k);
    Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:v});
    t.after(()=>{ if(old)Object.defineProperty(globalThis,k,old);else delete globalThis[k]; });
  }
}
test('扩展备款须逐字段匹配验包后的同一笔社区订单，禁止附加签名请求',()=>{
  assert.equal(matchesProposal(p,trade,marketAddress),true);
  for(const patch of [{network:'mock'},{version:2},{orderId:'z'},{marketAddress:'z'},{buyer:'z'},
    {price:'100001'},{fundingFee:50000},{lockFee:'0'},{settleFee:'1'},{termsHash:'e'.repeat(64)},
    {raw:'ff'},{sign:'all'}]) assert.equal(matchesProposal({...p,...patch},trade,marketAddress),false);
});
test('仅允许 4197 顶层社区根路径查询备款能力',async t=>{
  let calls=0;
  const w={};w.top=w;
  const l={origin:'http://127.0.0.1:4197',pathname:'/',search:''};
  set(t,{window:w,location:l,chrome:{runtime:{sendMessage:(id,msg,cb)=>{
    assert.equal(id,extensionId);assert.deepEqual(msg,{action:'web3ai.capabilities'});calls++;cb({funding:1});
  }}}});
  assert.equal(await canFund(signal),true);
  for(const patch of [{origin:'http://127.0.0.1:4196'},{pathname:'/index.html'},{search:'?a=1'}]){
    globalThis.location={...l,...patch};assert.equal(await canFund(signal),false);
  }
  globalThis.location=l;w.top={};assert.equal(await canFund(signal),false);
  w.top=w;assert.equal(await canFund(AbortSignal.abort()),false);
  assert.equal(calls,1);
});
test('新快照、身份、链和市场地址必须一致，已备款订单不得再次申请',async t=>{
  let summary=wallet, quotes=0;
  set(t,{fetch:async()=>Response.json(summary)});
  const quote=async a=>{quotes++;assert.equal(a,'extensionQuote');return {status:'ordered',proposal:p};};
  assert.ok(Object.isFrozen(await fundingProposal(trade,service(),quote,{},signal)));
  for(const patch of [{fundingPending:true},{termsTxId:buyer},{amount:'99999'},{seller:'q'},
    {status:'expired'},{buyer:'q'},{termsHash:'a'.repeat(64)}])
    await assert.rejects(fundingProposal(trade,service(patch),quote,{},signal));
  await assert.rejects(fundingProposal(trade,service({},{team:false,isolated:true}),quote,{},signal));
  for(const patch of [{connected:false},{did:trade.seller},{network:'mock'},{mode:'isolated'}]){
    summary={...wallet,...patch};await assert.rejects(fundingProposal(trade,service(),quote,{},signal));
  }
  assert.equal(quotes,1);
  summary={...wallet,marketAddress:'other'};
  await assert.rejects(fundingProposal(trade,service(),quote,{},signal));
});
test('单次批准只向本单交付签名原文，过期、取消、畸形回执及交易号不符时禁止自动重发',async t=>{
  const txId='1'.repeat(64), fields={digest:'f'.repeat(64)};
  let response,calls=0;
  set(t,{chrome:{runtime:{sendMessage:(id,msg,cb)=>{assert.deepEqual(msg,{action:'web3ai.fund',proposal:p});cb(response);}}}});
  const submit=async(a,data)=>{calls++;assert.equal(a,'extensionFund');assert.deepEqual(data,{...fields,raw:'ab',txId});return {status:'fundingPending',txId};};
  for(response of [null,{raw:'a',txId},{raw:'ab'.repeat(16001),txId},{raw:'ab',txId,other:1},{raw:'ab',txId:'q'}])
    await assert.rejects(fundWithExtension(p,submit,fields,signal));
  response={raw:'ab',txId};
  await assert.rejects(fundWithExtension(p,submit,fields,AbortSignal.abort()));
  assert.equal(calls,0);
  assert.equal((await fundWithExtension(p,submit,fields,signal)).txId,txId);
  assert.equal(calls,1);
  await assert.rejects(fundWithExtension(p,async()=>{calls++;return {status:'fundingPending',txId:buyer};},fields,signal));
  assert.equal(calls,2);
});
