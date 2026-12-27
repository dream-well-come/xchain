import test from 'node:test';
import assert from 'node:assert/strict';
import { createDemo } from '../demo/adapter.js';
import { fixtures } from '../demo/fixtures.js';
import { createCommunity } from '../src/community.js';

const actor = 'did:demo:alex';
const plan = { price: '100', durationMs: 86400000 };
const input = { ...plan, type: 'promote', actor, listingId: 'l4', requestId: 'demo-1' };
const listing = s => s.listings.find(l => l.id === input.listingId);
const setup = (s, promotions) => createCommunity({
  snapshot: () => s, board: { read: () => s }, submit: assert.fail, promotions,
});

test('推广在不同会话中可见，重复、并发和过期重放均不续期，不改变交易和评价', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const demo = createDemo();
  t.after(demo.close);
  const seller = demo.forUser(actor), buyer = demo.forUser('did:demo:lab');
  const before = await buyer.read();
  assert.deepEqual(before.promotionPlan, { ...plan, demo: true });
  const results = await Promise.allSettled([seller.execute(input),
    demo.forUser(actor).execute({ ...input, requestId: 'demo-2' })]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.deepEqual(results[0].value, { status: 'promoted', promotedUntil: now + plan.durationMs });
  await assert.rejects(seller.execute(input), /已在推广/);
  const after = await buyer.read();
  assert.equal(listing(after).promotedUntil, now + plan.durationMs);
  delete listing(after).promotedUntil;
  assert.deepEqual(before, after);
  t.mock.timers.tick(plan.durationMs);
  assert.equal(listing(await buyer.read()).promotedUntil, undefined);
  await assert.rejects(seller.execute(input), /未确认/);
  assert.equal((await seller.execute({ ...input, requestId: 'demo-3' })).promotedUntil, now + plan.durationMs * 2);
});

test('拒绝非本人、下架、改价、改时长和无效编号的推广请求', async t => {
  const seed = fixtures(), demo = createDemo(seed);
  t.after(demo.close);
  const api = demo.forUser(actor);
  for (const patch of [{ listingId: 'l1' }, { listingId: 'missing' }, { actor: 'did:demo:lab' }, { price: '1' },
    { price: 100 }, { durationMs: 1 }, { requestId: '' }, { requestId: ['x'] }]) {
    await assert.rejects(api.execute({ ...input, ...patch }));
  }
  listing(seed).active = false;
  await assert.rejects(api.execute(input), /失效/);
});

test('只投影服务端有效付款记录，忽略伪造字段、过期、未付和身份不符的推广', async () => {
  const s = { ...fixtures(), did: actor };
  const promotedUntil = Date.now() + 10000;
  const paid = { status: 'paid', promotedUntil, listingId: input.listingId, seller: actor, secret: 'PRIVATE' };
  listing(s).promotedUntil = promotedUntil;
  let order;
  const api = setup(s, { read: () => ({ plan: { ...plan, secret: 'PRIVATE' }, orders: [order] }), purchase: assert.fail });
  for (const patch of [{ status: 'pending' }, { status: 'failed' }, { promotedUntil: Date.now() },
    { promotedUntil: 'Infinity' }, { seller: 'other' }, { listingId: 'missing' }]) {
    order = { ...paid, ...patch };
    assert.equal(listing(await api.read()).promotedUntil, undefined);
  }
  order = paid;
  const view = await api.read();
  assert.equal(listing(view).promotedUntil, promotedUntil);
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE/);
  listing(s).active = false;
  assert.equal(listing(await api.read()).promotedUntil, undefined);
});

test('推广不提交协议，只将已确认的下单参数传给宿主，拒绝错误回执', async () => {
  const s = { ...fixtures(), did: actor };
  let result;
  const api = setup(s, { read: () => ({ plan, orders: [] }), purchase(order) {
    assert.deepEqual(order, { ...plan, requestId: input.requestId, seller: actor, listingId: input.listingId });
    return { ...order, status: 'paid', promotedUntil: Date.now() + plan.durationMs, ...result };
  } });
  for (result of [{ seller: 'fake' }, { requestId: 'other' }, { listingId: 'l1' }, { status: 'failed' },
    { price: '1' }, { durationMs: 1 }, { promotedUntil: -1 }]) await assert.rejects(api.execute(input), /未确认/);
  result = { status: 'pending' };
  assert.deepEqual(await api.execute({ ...input, promotedUntil: Infinity, seller: 'fake', token: 'private' }),
    { status: 'pending' });
});

test('推广服务不可用时可照常读社区和发布需求，旧记录未补造时间', async () => {
  const s = { ...fixtures(), did: actor };
  delete listing(s).publishedAt;
  for (const promotions of [undefined, { read() { throw new Error('offline'); } }]) {
    const api = setup(s, promotions);
    const view = await api.read();
    assert.equal(view.promotionPlan, undefined);
    assert.equal(listing(view).publishedAt, undefined);
    await assert.rejects(api.execute(input), /不可用/);
  }
  const board = { read: () => s, post() {} };
  let calls = 0;
  const api = createCommunity({ snapshot: () => s, board, promotions: { read() { calls++; } } });
  await api.execute({ ...s.demands[0], actor, type: 'demand' });
  assert.equal(calls, 0);
});

test('新挂单和需求使用可信服务时间，忽略客户端指定的发布时间、推广状态', async t => {
  const demo = createDemo();
  t.after(demo.close);
  const api = demo.forUser(actor);
  const s = await api.read();
  const start = Date.now();
  const fake = { actor, publishedAt: 1, promotedUntil: start + 10000 };
  await api.execute({ ...s.demands[0], type: 'demand', ...fake });
  await api.execute({ ...listing(s), type: 'list', ...fake });
  const result = await api.read();
  for (const rows of [result.listings, result.demands]) {
    assert.ok(rows[0].publishedAt >= start && rows[0].publishedAt <= Date.now());
    assert.ok(rows[0].publishedAt > rows[1].publishedAt);
    assert.equal(rows[0].promotedUntil, undefined);
  }
});
