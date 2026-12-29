import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createDemo } from '../demo/adapter.js';
import { createBoard } from '../src/board.js';
import { canEditListing, canEditDemand, prepare } from '../src/community.js';

const seller = 'did:demo:alex', buyer = 'did:demo:lin';
const fingerprint = 'sha256:' + 'e'.repeat(64);
const sample = { rate:10, unit:'条', count:2, total:20, text:'商品\n样本甲\n样本乙' };

async function setup(t) {
  const demo = createDemo();
  t.after(demo.close);
  const s = demo.forUser(seller), b = demo.forUser(buyer);
  await s.execute({ type:'asset', actor:seller, fingerprint, title:'原件', level:'raw', summary:'商品原件' });
  const listing = { type:'list', actor:seller, fingerprint, price:'300', delivery:'key', mode:'bundle',
    summary:'商品价格', license:'use', evidence:'原始凭据', sample };
  const receipt = await s.execute(listing);
  const demand = { type:'demand', actor:buyer, title:'采购', summary:'采购价格', deliveries:['key'], budget:'600',
    maxTotal:'700', license:'use', expiresAt:Date.now()+3600000 };
  await b.execute(demand);
  const state = await s.read();
  const listingId = state.listings[0].id, demandId = state.demands[0].id;
  const edit = { ...listing, type:'editListing', title:'商品表', listingId, listingRevision:0, sample:undefined };
  const revise = { ...demand, type:'editDemand', demandId, demandRevision:0, title:'采购明细' };
  const offer = { type:'offer', actor:seller, listingId, demandId, price:'300' };
  const buy = { type:'buy', actor:buyer, listingId, price:'300' };
  const withdraw = { type:'withdraw', actor:seller, listingId, listingRevision:0 };
  return { s,b,demo,state,edit,revise,offer,buy,listingId,demandId,withdraw,listing,receipt };
}

test('链下挂单立即可见，仅本人可按当前版本撤销，撤销后旧样本、旧报价和旧购买请求均失效', async t=>{
  const { s,b,state,edit,withdraw,listing,listingId,offer,buy,receipt } = await setup(t);
  assert.deepEqual(receipt,{status:'saved',listingId});
  assert.match(listingId,/^[a-f0-9]{64}$/);
  assert.ok((await b.read()).listings[0].offchain);
  assert.deepEqual(prepare(state,{...withdraw,seller:buyer,private:'无关字段'}).record,{type:'withdraw',seller,listingId});
  await assert.rejects(b.execute({...withdraw,actor:buyer}),/自己/);
  await s.execute(edit);
  await assert.rejects(s.execute(withdraw),/修改/);
  const results = await Promise.allSettled([s.execute({...withdraw,listingRevision:1}),
    b.execute({...buy,listingRevision:1}),s.execute({...offer,listingRevision:1})]);
  assert.deepEqual(results.map(r=>r.status),['fulfilled','rejected','rejected']);
  assert.deepEqual(results[0].value,{status:'withdrawn',listingId});
  assert.ok(!(await b.read()).listings.some(l=>l.id===listingId));
  await assert.rejects(b.readSample(listingId),/不存在/);
  await assert.rejects(s.execute(withdraw),/不存在/);
  assert.deepEqual((await s.read()).assets,state.assets);
  assert.notEqual((await s.execute(listing)).listingId,listingId);
});

test('本人可修改数据公开信息、报价、授权和样本，保留指纹、排序、推广和资产信息', async t=>{
  const { s,b,state,edit,listingId } = await setup(t);
  const original = state.listings[0];
  assert.ok(canEditListing(state,original));
  await assert.rejects(b.execute({...edit,actor:buyer}),/自己/);
  await assert.rejects(s.execute({...edit,fingerprint:state.assets[0].fingerprint}),/指纹/);
  await assert.rejects(s.execute({...edit,price:'0'}),/测试币金额无效/);
  await assert.rejects(s.execute({...edit,delivery:'link'}),/条件/);
  await assert.rejects(s.execute({...edit,title:original.title}),/没有变化/);
  await s.execute({type:'promote',actor:seller,listingId,...state.promotionPlan,requestId:'order1'});
  const end = (await s.read()).listings[0].promotedUntil;
  const change = { ...edit,price:'400',listingTags:['销量'],license:'train',evidence:'',delivery:'result',mode:'perUse',
    publishedAt:1, level:'processed',seller:buyer };
  await s.execute(change);
  const after = await s.read(), fresh = after.listings[0];
  assert.equal(fresh.id,original.id);
  assert.equal(fresh.seller,seller);
  assert.equal(fresh.level,'raw');
  assert.equal(fresh.publishedAt,original.publishedAt);
  assert.equal(fresh.promotedUntil,end);
  assert.equal(fresh.evidence,undefined);
  assert.equal(fresh.title,change.title);
  assert.equal(fresh.price,'400');
  assert.equal(fresh.delivery,'result');
  assert.deepEqual(fresh.tags,['销量']);
  assert.deepEqual(after.assets,state.assets);
  assert.equal(fresh.revision,1);
  assert.deepEqual(await b.readSample(listingId),sample);
  assert.ok(!fresh.sample.hash && !JSON.stringify(after).includes('样本甲'));
  await assert.rejects(s.execute(edit),/修改/);
  await s.execute({...change, listingRevision:1, sample:null});
  await assert.rejects(b.readSample(listingId),/样本/);
  await s.execute({...change, listingRevision:2, sample:{...sample,rate:5,count:1,text:'商品\n样本丙'}});
  assert.equal((await b.readSample(listingId)).rate,5);
});

test('需求编辑复用发布校验，清除可选条件，保留原时间，过期后不允许改期复活', async t=>{
  const { s,b,state,revise,offer } = await setup(t);
  assert.ok(!canEditDemand(state,state.demands[0]));
  await assert.rejects(s.execute({...revise,actor:seller}),/自己/);
  await assert.rejects(b.execute({...revise,deliveries:[]}),/交付/);
  await assert.rejects(b.execute({...revise,budget:'-2'}),/测试币金额无效/);
  await assert.rejects(b.execute({...revise,expiresAt:Date.now()}),/截止/);
  const before = (await b.read()).demands[0];
  assert.throws(()=>prepare({...state,did:buyer},{...revise,expiresAt:before.expiresAt+500},before.expiresAt),/截止/);
  await b.execute({...revise,budget:'900',license:'',maxTotal:'',tags:['采购'],buyer:seller});
  const current = (await b.read()).demands[0];
  assert.equal(current.id,before.id);
  assert.equal(current.buyer,buyer);
  assert.equal(current.publishedAt,before.publishedAt);
  assert.equal(current.maxTotal,undefined);
  assert.equal(current.license,undefined);
  assert.equal(current.revision,1);
  await assert.rejects(b.execute(revise),/修改/);
  await assert.rejects(s.execute(offer),/修改/);
});

test('并发报价和修改互斥，响应后买卖双方都不可再编辑，过期失效的响应仍保留约定', async t=>{
  const { s,b,state,offer,revise,edit,buy,withdraw } = await setup(t);
  const results = await Promise.allSettled([s.execute(offer),b.execute(revise),s.execute(edit),s.execute(withdraw)]);
  assert.deepEqual(results.map(r=>r.status),['fulfilled','rejected','rejected','rejected']);
  const after = await b.read();
  assert.equal(after.demands[0].title,state.demands[0].title);
  assert.ok(!canEditDemand(after,after.demands[0]));
  assert.ok(!canEditListing({...after,did:seller},after.listings[0]));
  after.demands[0].expiresAt=1;
  assert.ok(!canEditListing({...after,did:seller},after.listings[0]));
  await b.execute({...buy,demandId:offer.demandId});
  await assert.rejects(s.execute(edit),/交易/);
});

test('同版本同时修改和旧价下单仅允许一个请求成功，创建订单后取消仍不能追改', async t=>{
  const { demo,s,b,buy,edit,withdraw } = await setup(t);
  const second = demo.forUser(seller);
  const calls = await Promise.allSettled([s.execute(edit),second.execute({...edit,title:'丢失的更新'}),b.execute(buy)]);
  assert.deepEqual(calls.map(r=>r.status),['fulfilled','rejected','rejected']);
  assert.equal((await s.read()).listings[0].title,edit.title);
  const { orderId } = await b.execute({...buy,listingRevision:1});
  const order = (await b.read()).trades.find(t=>t.id===orderId);
  const update = {...edit,listingRevision:1,price:'500'};
  await assert.rejects(s.execute(update),/交易/);
  demo.transfer(buyer,{action:'cancel',tradeId:order.id,txId:order.txId,fingerprint});
  await assert.rejects(s.execute(update),/交易/);
  await assert.rejects(s.execute({...withdraw,listingRevision:1}),/交易/);
});

test('SQLite 写入时复核需求版本及首条报价，旧版本写入不覆盖现有响应', t=>{
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const board = createBoard(db);
  board.post({ type:'demand',buyer,title:'旧需求',expiresAt:Date.now()+360000 });
  const { id,...d } = board.read().demands[0];
  const edit = {...d,type:'editDemand',title:'新需求',demandId:id,demandRevision:0};
  const offer = { type:'offer',seller,demandId:id,listingId:'listing' };
  board.editDemand(edit);
  assert.throws(()=>board.post(offer),/修改/);
  board.post({...offer,demandRevision:1});
  assert.throws(()=>board.editDemand({...edit,demandRevision:1}),/响应/);
  assert.equal(board.read().demands[0].revision,1);
});
