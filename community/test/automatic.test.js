import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPairing } from '../demo/automatic.js';
import { createSignals } from '../demo/signals.js';
import { automaticOrder } from '../src/transfer.js';
import { automaticTransfers } from '../src/automatic.js';
import { buyerId, sellerPacketId } from '../src/vault.js';

const fp = 'sha256:' + 'a'.repeat(64);
function data(did='B',changes={}) {
  const terms = {seller:'S',delivery:'key',fingerprint:fp,mode:'bundle',license:'use'};
  const trade = {...terms,network:'xctest2',buyer:'B',id:'1',listingId:'L',amount:'100000',
    status:'ordered',lockFee:'50000',settleFee:'50000',commission:'0',sellerNet:'100000',...changes};
  return {did,automaticTransfer:true,trades:[trade],chain:{identityStatus:'active'},
    listings:[{...terms,id:'L',price:'100000',active:true}]};
}

test('只允许同单买卖双方就绪，按角色过期，旧条款不复用',() => {
  let now = 0;
  const pair = createPairing(() => now);
  const ready = ['1','1','other'];
  assert.deepEqual(pair(data('X'),ready),[]);
  assert.deepEqual(pair(data(),ready),[]);
  assert.deepEqual(pair(data(),ready),[]);
  assert.deepEqual(pair(data('S'),ready),['1']);
  assert.deepEqual(pair(data('S',{lockFee:'75000'}),ready),[]);
  assert.deepEqual(pair(data('B',{lockFee:'75000'}),ready),['1']);
  now += 30000;
  assert.deepEqual(pair(data('B',{lockFee:'75000'}),ready),[]);
  for (const invalid of [false,null,'1',{},[{}],[''],['a'.repeat(129)],Array(65).fill('1')])
    assert.throws(() => pair(data(),invalid),/无效/);
});

test('模拟交易、云盘、已经备款、撤单、撤块泄密和条款不一致不触发自动收发',() => {
  for (const override of [{network:null},{status:'pending'},{status:'locked'},{status:'expired'},
    {status:'failed'},{status:'confirmed'},{cloudStatus:'sent'},{cloudStatus:'requested'},
    {delivered:true},{secretExposed:true},{claimHistory:['old']},{disclosureRisk:true},
    {prepared:true},{fundingPending:true},{amount:'20'},{buyer:'S'},{sellerNet:'9999'},{fingerprint:'bad'}]) {
    const s = data('B',override);
    assert.equal(automaticOrder(s,s.trades[0]),undefined,JSON.stringify(override));
  }
  for (const change of [s => s.chain.guest = true,s => s.chain.identityStatus = 'pending',
    s => s.listings[0].active = false,s => s.trades[0].cloudStatus = 'requested']) {
    const s = data();
    const pair = createPairing();
    pair(data('S'),['1']);
    change(s);
    assert.deepEqual(pair(s,['1']),[]);
    assert.throws(() => createSignals()(s,'1',{}),/仅允许/);
  }
});

test('结果订单只传附件和另选的结果，准备期间不配对',() => {
  const s = data('S',{delivery:'result',inputFingerprint:'sha256:' + 'b'.repeat(64)});
  const t = s.trades[0];
  s.listings[0].delivery = 'result';
  const input = automaticOrder(s,t);
  assert.equal(input.input,true);
  t.inputReceived = true;
  assert.equal(automaticOrder(s,t),undefined);
  t.resultFingerprint = t.fingerprint;
  assert.equal(automaticOrder(s,t),undefined);
  t.resultFingerprint = 'sha256:' + 'c'.repeat(64);
  const result = automaticOrder(s,t);
  assert.equal(result.input,false);
  assert.notEqual(result.context,input.context);
  assert.equal(result.listing.fingerprint,t.resultFingerprint);
});

test('缺少文件不发起连接，重用本单密文，已收到的买单仅显示付款入口',async () => {
  const sent = [], saved = new Set();
  const transfer = automaticTransfers({pair:args => { sent.push(args); return []; }},()=>{},id => saved.has(id));
  const seller = data('S'), buyer = data();
  await transfer.sync(seller);
  assert.equal(transfer.get('1').stage,'missing');
  assert.deepEqual(sent,[]);
  const {context} = transfer.get('1').order;
  saved.add(sellerPacketId(context));
  await transfer.sync(seller);
  assert.equal(transfer.get('1').stage,'waiting');
  assert.deepEqual(sent,[{actor:'S',ready:['1']}]);
  saved.add(buyerId(context));
  await transfer.sync(buyer);
  assert.equal(transfer.get('1').stage,'ready');
  assert.equal(sent.length,1);
  await transfer.sync(data('B',{status:'locked'}));
  assert.equal(transfer.get('1'),undefined);
});

test('慢配对跨多次轮询仍只请求一次，返回后按原单复核',async () => {
  const pending = Promise.withResolvers(), paired = Promise.withResolvers();
  let calls = 0, reads = 0;
  const transfer = automaticTransfers({pair:() => { calls++; paired.resolve(); return pending.promise; }},()=>{},()=>false);
  const service = {poll:() => { reads++; return data('B',{status:'locked'}); }};
  const first = transfer.sync(data(),service);
  await paired.promise;
  for (let i = 0; i < 3; i++) await transfer.sync(data(),service);
  pending.resolve(['1','1']);
  await first;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls,1);
  assert.equal(reads,1);
  assert.equal(transfer.get('1').stage,'paused');
});

test('旧配对响应在身份切换、暂停、撤单、条款变化和关页后不能启动连接',async () => {
  for (const action of ['identity','stop','pause','resume','cancel','replace','disabled']) {
    const pending = Promise.withResolvers(), paired = Promise.withResolvers();
    const transfer = automaticTransfers({pair:() => { paired.resolve(); return pending.promise; }},()=>{},()=>false);
    let reads = 0;
    const job = transfer.sync(data(),{read:() => { reads++; return data(); }});
    await paired.promise;
    if (action === 'identity') await transfer.sync(data('X'));
    if (action === 'stop') transfer.stop();
    if (action === 'pause') transfer.pause('1');
    if (action === 'resume') { transfer.pause('1'); transfer.resume('1'); }
    if (action === 'cancel') await transfer.sync(data('B',{status:'cancelled'}));
    if (action === 'replace') await transfer.sync(data('B',{lockFee:'75000'}));
    if (action === 'disabled') await transfer.sync({...data(),automaticTransfer:false});
    pending.resolve(['1']);
    await job;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads,0);
    assert.equal(transfer.get('1')?.stage,action === 'pause' ? 'paused' : action === 'resume' ? 'waiting' : undefined);
  }
});

test('超过一批的订单轮换检查，单次最多上报 64 个订单号，缺少授权能力的旧服务保留原交互',async () => {
  const state = data(), batches = [];
  state.trades = Array.from({length:70},(_,i) => ({...state.trades[0],id:String(i)}));
  const queue = automaticTransfers({pair:({ready}) => { batches.push(ready); return []; }},()=>{},()=>false);
  await queue.sync(state);
  await queue.sync(state);
  assert.ok(batches.every(v => v.length <= 64));
  assert.equal(new Set(batches.flat()).size,70);
  await queue.sync({...state,automaticTransfer:false});
  assert.equal(queue.get('1'),undefined);
  assert.equal(batches.length,2);
});

test('慢网复核期间续报握手订单，钱包忙时不再上报其他订单，暂停立即取消复核',async t => {
  let now = 1000;
  t.mock.method(Date,'now',() => now);
  const pair = createPairing(), buyer = data(), seller = data('S');
  buyer.chain.plugin = true;
  const pending = Promise.withResolvers(), batches = [];
  let reads = 0, checking;
  const service = {poll(signal) { reads++; checking=signal; return pending.promise; }};
  const auto = automaticTransfers({pair:({ready}) => {
    batches.push(ready);
    return pair(buyer,ready);
  }},()=>{},()=>false);
  assert.deepEqual(pair(seller,['1']),[]);
  await auto.sync(buyer,service);
  await new Promise(done => setImmediate(done));
  assert.ok(auto.connecting && auto.pending && checking instanceof AbortSignal);
  buyer.trades.push({...buyer.trades[0],id:'2'});
  now += 15000;
  await auto.sync(buyer,service);
  now += 16000;
  assert.deepEqual(pair(seller,['1']),['1']);
  assert.deepEqual(batches,[['1'],['1']]);
  assert.equal(reads,1);
  auto.pause('1');
  assert.equal(checking.aborted,true);
  assert.equal(auto.connecting,false);
  pending.resolve(buyer);
  await new Promise(done => setImmediate(done));
  await auto.sync(buyer,service);
  assert.deepEqual(batches.at(-1),['2']);
  assert.equal(auto.get('1').stage,'paused');
  auto.stop();
});

test('超时显示重试次数，撤销的订单不再重试，同批次优先匹配同一单',async t => {
  let now = 1000;
  t.mock.method(Date,'now',() => now);
  const buyer = data(), phases = [];
  buyer.chain.plugin = true;
  buyer.trades.unshift({...buyer.trades[0],id:'2'});
  const auto = automaticTransfers({pair:({ready}) => [...ready]},job => phases.push(job.text),()=>false);
  const service = {poll:async () => {throw new DOMException('timeout','TimeoutError');}};
  await auto.sync(buyer,service);
  await new Promise(done => setImmediate(done));
  assert.match(auto.get('1').text,/社区响应超时.*1\/4/);
  assert.equal(auto.get('2').failures,0);
  now += 3000;
  await auto.sync(buyer,service);
  await new Promise(done => setImmediate(done));
  assert.ok(phases.some(text => text.includes('第 1/4 次重连')));
  assert.equal(auto.get('1').failures,2);
  await auto.sync({...buyer,trades:[]},service);
  assert.equal(auto.pending,false);
});
