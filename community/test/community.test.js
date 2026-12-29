import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtures } from '../demo/fixtures.js';
import { createCommunity, demandOpen, fits, prepare } from '../src/community.js';

const actor = 'did:demo:alex', lab = 'did:demo:lab';
const state = (did = actor) => ({ ...fixtures(), did });
const offer = { type: 'offer', actor, listingId: 'l4', demandId: 'd4', price: '775' };
const buy = { type: 'buy', actor, listingId: 'l2', price: '620', analysis: ' 统计词频 ' };
const demand = { type: 'demand', actor, title: '客流', summary: '含时间戳', budget: '500',
  deliveries: ['key', 'key'], expiresAt: Date.now() + 86400000 };

test('只能发布自己的资产，公开字段来自白名单，金额和交易条件严格校验', () => {
  const s = state();
  const asset = s.assets.at(-1);
  asset.secret = '私密内容';
  const { fingerprint, title, tags, level } = asset;
  const input = { type: 'list', actor, fingerprint, seller: lab, raw: '原文',
    price: '9007199254740993', mode: 'perUse', delivery: 'result', license: 'train',
    summary: ' 标签包 ', evidence: ' 证据引用 ' };
  assert.deepEqual(prepare(s, input), { record: { type: 'list', seller: actor, fingerprint,
    title, tags, level, price: input.price, mode: 'perUse', delivery: 'result', license: 'train',
    summary: '标签包', evidence: '证据引用' } });
  for (const patch of [
    { fingerprint: s.assets[0].fingerprint }, { license: 'constructor' }, { mode: 'subscription' },
    { delivery: 'api' }, { summary: ' ' }, { summary: '字'.repeat(501) },
    { title: ' ' }, { title: null }, { title: '字'.repeat(81) },
    ...[500, '0', '01', '-1', '1.5', '1e5', ' '].map(price => ({ price })),
  ]) assert.throws(() => prepare(s, { ...input, ...patch }));
});

test('购买核对最新挂牌价和双方身份，分析请求只传给链下通道', () => {
  const s = state();
  const { record, context } = prepare(s, { ...buy, amount: '1', seller: actor, mode: 'bundle' });
  assert.deepEqual(context, { analysis: '统计词频' });
  assert.deepEqual(record, { type: 'buy', listingId: 'l2', buyer: actor, seller: 'did:demo:zhou',
    amount: '620', fingerprint: s.listings[1].fingerprint, license: 'use', mode: 'perUse', delivery: 'result' });
  assert.deepEqual(prepare(s, { ...buy, listingId: 'l1', price: '1240' }).context, {});
  assert.throws(() => prepare(s, { ...buy, price: '1' }), /价格/);
  assert.throws(() => prepare(s, { ...buy, analysis: '' }), /分析请求/);
  assert.throws(() => prepare(s, { type: 'buy', actor, listingId: 'l4', price: '775' }), /自己/);
  s.listings[1].active = false;
  assert.throws(() => prepare(s, buy), /失效/);
});

test('需求截止时间、金额与可接受交付方式有效，买方不可伪造', () => {
  const s = state(), now = demand.expiresAt - 1;
  const { post } = prepare(s, { ...demand, buyer: lab }, now);
  assert.equal(post.buyer, actor);
  assert.deepEqual(post.deliveries, ['key']);
  for (const patch of [{ expiresAt: now }, { expiresAt: Infinity }, { title: '字'.repeat(81) },
    { budget: '0' }, { deliveries: [] }, { deliveries: ['api'] }]) {
    assert.throws(() => prepare(s, { ...demand, ...patch }, now));
  }
});

test('核对响应资格和预算，只允许需求方接受已提交的挂单', () => {
  const s = state(), d = s.demands.at(-1), l = s.listings[3];
  assert.equal(fits({ ...d, budget: l.price }, l), true);
  for (const patch of [{ price: '1201' }, { active: false }, { seller: lab }, { delivery: 'other' }])
    assert.equal(fits(d, { ...l, ...patch }), false);
  const accept = { ...offer, type: 'buy', actor: lab };
  assert.throws(() => prepare(state(lab), accept), /报价/);
  assert.throws(() => prepare(state(lab), { ...offer, actor: lab }), /自己的挂单/);
  const { post } = prepare(s, offer);
  assert.deepEqual(post, { type: 'offer', seller: actor, demandId: d.id, listingId: l.id });
  s.offers.push(post);
  assert.throws(() => prepare(s, offer), /已提交/);
  assert.throws(() => prepare(s, { ...accept, actor }), /本人需求/);
  s.did = lab;
  const { record, context } = prepare(s, accept);
  assert.equal(record.amount, l.price);
  assert.equal('demandId' in record, false);
  assert.deepEqual(context, { demandId: d.id });
  assert.equal(demandOpen(s, d, d.expiresAt), false);
  assert.throws(() => prepare(s, accept, d.expiresAt), /截止/);
  s.trades.push({ demandId: d.id, buyer: lab, status: 'pending' });
  assert.throws(() => prepare(s, accept), /已接单/);
  s.trades.at(-1).status = 'failed';
  assert.equal(demandOpen(s, d), true);
});

test('仅确认成交双方各评一次，仅被评方可公开回复一次', () => {
  const s = state();
  const review = { type: 'review', actor, tradeId: 't13', text: ' 满意 ', score: 5 };
  const reply = { type: 'reply', actor, reviewId: 'r13', text: ' 谢谢 ' };
  for (const score of [0, 6, 2.5, '5']) assert.throws(() => prepare(s, { ...review, score }), /评分/);
  assert.throws(() => prepare(state(lab), { ...review, actor: lab }), /双方/);
  assert.throws(() => prepare(state(lab), { ...reply, actor: lab }), /被评方/);
  const { record } = prepare(s, review);
  assert.deepEqual(record, { type: 'review', author: actor, tradeId: 't13', text: '满意', score: 5 });
  s.reviews.push(record);
  assert.throws(() => prepare(s, review), /已评价/);
  assert.equal(prepare(s, reply).record.text, '谢谢');
  assert.throws(() => prepare(s, { ...reply, reviewId: 'r12' }), /一次/);
  s.reviews.pop();
  s.trades.find(t => t.id === 't13').status = 'pending';
  assert.throws(() => prepare(s, review), /已确认/);
  assert.throws(() => prepare(s, reply), /被评方/);
});

test('对方评价只影响展示，不改变挂单价格、交易条件或提交意图', () => {
  const s = state();
  const intent = prepare(s, buy);
  s.reviews = [];
  assert.deepEqual(prepare(s, buy), intent);
  for (const score of [1, 5]) {
    s.reviews = s.trades.map(t => ({ id: 'review-' + t.id, tradeId: t.id, author: t.buyer, score, text: '评价' }));
    assert.deepEqual(prepare(s, buy), intent);
  }
});

test('交付独立于链上提交，仅由已确认成交的卖方发起，交付内容不进入公开记录', async () => {
  const s = state();
  const t = s.trades.find(t => t.id === 't12');
  const input = { type: 'deliver', actor, tradeId: t.id, buyer: '伪造', delivery: 'result', key: '保密' };
  const adapters = { snapshot: () => s, board: { read: () => s }, submit: () => assert.fail('交付不应广播') };
  assert.throws(() => prepare(s, input), /已交付/);
  t.delivered = false;
  for (const status of ['pending', 'failed', 'approvalRequired']) {
    t.status = status;
    assert.throws(() => prepare(s, input), /已确认/);
  }
  t.status = 'confirmed';
  await assert.rejects(createCommunity(adapters).execute(input), /未接入/);
  let result;
  const api = createCommunity({ ...adapters, deliver(args) {
    assert.deepEqual(args, { tradeId: t.id, txId: t.txId, listingId: t.listingId,
      buyer: t.buyer, seller: t.seller, delivery: 'key' });
    return result;
  } });
  await assert.rejects(api.execute(input), /尚未确认/);
  result = { status: 'delivered', secret: '保密' };
  assert.deepEqual(await api.execute(input), { status: 'delivered' });
});

test('声明绑定真实挂单指纹和当前身份，禁止编造目标、编辑或删除', () => {
  const s = state();
  const input = { type: 'statement', actor, listingId: 'l1', fingerprint: '伪造', author: lab, text: ' 来源描述 ' };
  assert.deepEqual(prepare(s, input).record, { type: 'statement', fingerprint: s.listings[0].fingerprint, author: actor, text: '来源描述' });
  assert.throws(() => prepare(s, { ...input, listingId: 'missing' }), /不存在/);
  assert.throws(() => prepare(s, { type: 'delete', actor }), /不支持/);
});

test('每次重读身份，需求只发到社区，未确认、需再签和拒绝不会被当成成交', async () => {
  const s = state(), posts = [], submitted = [];
  let receipt;
  const service = createCommunity({
    snapshot: () => ({ ...s, demands: [] }), board: { read: () => s, post: p => posts.push(p) },
    submit(record, context) { submitted.push({ record, context }); return receipt; },
  });
  assert.deepEqual((await service.read()).demands, s.demands);
  assert.deepEqual(await service.execute(demand), { status: 'saved' });
  assert.deepEqual(posts, [prepare(s, demand).post]);
  s.did = lab;
  await assert.rejects(service.execute(buy), /身份/);
  assert.equal(submitted.length, 0);
  s.did = actor;
  for (receipt of [{ status: 'pending' }, { status: 'approvalRequired' }, { status: 'confirmed', txId: 'tx' }]) {
    assert.deepEqual(await service.execute(buy), receipt);
    assert.deepEqual(submitted.at(-1), prepare(s, buy));
  }
  for (receipt of [null, { status: 'rejected' }, { status: 'confirmed', txId: ' ' }])
    await assert.rejects(service.execute(buy), /状态未知|缺少确认凭证/);
  receipt = Promise.reject(new Error('用户拒绝签名'));
  await assert.rejects(service.execute(buy), /用户拒绝签名/);
});

test('只返回当前用户资产与公开字段，异步提交期间拒绝重复请求', async () => {
  const s = state();
  s.identities[0].privateKey = 'PRIVATE';
  s.assets.find(a => a.owner === actor).localPath = 'PRIVATE';
  s.trades[0].analysis = 'PRIVATE';
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const service = createCommunity({
    snapshot: () => structuredClone({ ...s, secret: 'PRIVATE' }),
    board: { read: () => s },
    submit() {
      started.resolve();
      return pending.promise;
    },
  });
  const view = await service.read();
  assert.ok(view.assets.length && view.assets.every(a => a.owner === actor));
  assert.ok(!JSON.stringify(view).includes('PRIVATE'));
  const first = service.execute(buy);
  await started.promise;
  await assert.rejects(service.execute(buy), /重复操作/);
  pending.resolve({ status: 'pending', txId: 'tx', extra: 'PRIVATE' });
  assert.deepEqual(await first, { status: 'pending', txId: 'tx' });
});

test('链下挂单回执只返回挂单编号，撤销必须匹配目标编号，交易不得接受挂单回执', async () => {
  const s = state(), listingId = 'a'.repeat(64);
  s.chain = { offchainListings:true, lockFee:'1', settleFee:'1' };
  const list = { type:'list', actor, fingerprint:s.assets.at(-1).fingerprint, price:'500', license:'train',
    mode:'bundle', delivery:'key', summary:'摘要' };
  const withdraw = { type:'withdraw', actor, listingId };
  s.listings.push({ id:listingId, ...prepare(s,list).record, offchain:true, signature:'PRIVATE' });
  const receipt = { status:'saved', listingId, txId:'不应返回', signature:'PRIVATE' };
  const service = createCommunity({ snapshot:()=>s, board:{read:()=>s}, submit:()=>receipt, canEditListing:true });
  assert.deepEqual(await service.execute(list),{ status:'saved',listingId });
  await assert.rejects(service.execute(withdraw),/撤销结果/);
  await assert.rejects(service.execute({...buy,listingId:'l1',price:'1240'}),/状态未知/);
  receipt.listingId = 'bad';
  await assert.rejects(service.execute(list),/编号/);
  receipt.status = 'withdrawn';
  await assert.rejects(service.execute(withdraw),/撤销结果/);
  receipt.listingId = listingId;
  assert.deepEqual(await service.execute(withdraw),{ status:'withdrawn',listingId });
  s.chain.offchainListings = false;
  await assert.rejects(service.execute(withdraw),/未接入/);
});

test('成交存证仅向交易双方投影摘要和交易号，排除签名快照和无效字段', async () => {
  const s = state(), t = s.trades[0];
  s.chain = {height:120};
  t.fundingHeight = 120;
  Object.assign(t,{status:'ordered',fundingPending:true,termsHash:'a'.repeat(64),termsTxId:'b'.repeat(64),listing:{signature:'PRIVATE'}});
  Object.assign(s.listings[0],{offchain:true,signature:'PRIVATE'});
  const service = createCommunity({ snapshot:()=>s, board:{read:()=>s} });
  for (const did of [t.seller,t.buyer,'other']) {
    s.did = did;
    const view = await service.read();
    assert.equal(view.listings[0].offchain,true);
    assert.doesNotMatch(JSON.stringify(view),/PRIVATE/);
    assert.equal(view.trades[0].termsHash, did === 'other' ? undefined : t.termsHash);
    assert.equal(view.trades[0].termsTxId, did === 'other' ? undefined : t.termsTxId);
    assert.equal(view.trades[0].fundingPending, did === 'other' ? undefined : true);
    assert.equal(view.trades[0].fundingHeight, did === 'other' ? undefined : 120);
  }
  s.did = t.buyer;
  for (const h of [0,121,-1,99.5,'119',null]) {
    t.fundingHeight = h;
    assert.equal((await service.read()).trades[0].fundingHeight,0);
  }
  t.fundingHeight = 119;
  t.status = 'locked';
  assert.equal((await service.read()).trades[0].fundingHeight,undefined);
  t.status = 'ordered';
  t.termsHash = [t.termsHash];
  t.termsTxId = 'PRIVATE';
  assert.equal((await service.read()).trades[0].fundingHeight,undefined);
  assert.equal((await service.read()).trades[0].termsHash,undefined);
  assert.equal((await service.read()).trades[0].termsTxId,undefined);
});
