import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDemo } from '../demo/adapter.js';
import { createBoard } from '../src/board.js';
import { reputation } from '../src/reputation.js';

async function submitTwice(service, input, error) {
  const results = await Promise.allSettled([service.execute(input), service.execute(input)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(results.find(r => r.status === 'rejected').reason.message, /重复操作|已提交/);
  await assert.rejects(service.execute(input), error);
}

test('双身份从需求、报价到确认成交、互评、公开回复和来源声明', async t => {
  const demo = createDemo();
  t.after(demo.close);
  const seller = 'did:demo:alex', buyer = 'did:demo:lab';
  const sell = demo.forUser(seller), buy = demo.forUser(buyer);
  const { fingerprint } = (await sell.read()).assets.at(-1);
  const price = '930', secret = '仅限链下的私密内容';
  await buy.execute({ type: 'demand', actor: buyer, budget: '1000', title: '会员分析',
    summary: '按月比较', expiresAt: Date.now() + 86400000, deliveries: ['result'], raw: secret });
  await sell.execute({ type: 'list', actor: seller, fingerprint, price, license: 'use',
    delivery: 'result', mode: 'perUse', summary: '按月统计', privateKey: secret });
  const state = await buy.read();
  assert.ok(state.assets.every(a => a.owner === buyer));
  const demandId = state.demands[0].id, listingId = state.listings[0].id;
  const offer = { type: 'offer', actor: seller, listingId, demandId, price };
  const accept = { ...offer, type: 'buy', actor: buyer, analysis: secret };
  await assert.rejects(buy.execute(accept), /有效报价/);
  await submitTwice(sell, offer, /已提交/);
  assert.equal((await buy.read()).trades.some(t => t.demandId === demandId), false);
  await submitTwice(buy, accept, /已接单/);
  const { trades } = await sell.read();
  const deals = trades.filter(t => t.demandId === demandId);
  assert.equal(deals.length, 1);
  assert.equal(deals[0].amount, price);
  const delivery = { type: 'deliver', tradeId: deals[0].id, actor: seller };
  await assert.rejects(buy.execute({ ...delivery, actor: buyer }), /卖方/);
  await submitTwice(sell, delivery, /已交付/);
  assert.equal((await buy.read()).trades[0].delivered, true);

  const review = { type: 'review', actor: buyer, tradeId: deals[0].id, text: '统计准确', score: 5 };
  await submitTwice(buy, review, /已评价/);
  const reviewId = (await sell.read()).reviews[0].id;
  await sell.execute({ ...review, actor: seller, text: '沟通及时', score: 4 });
  await submitTwice(sell, { type: 'reply', actor: seller, reviewId, text: '谢谢' }, /一次/);
  await sell.execute({ type: 'statement', actor: seller, listingId, text: '自有门店汇总' });
  const result = await buy.read();
  const { statements, reviews } = result;
  assert.equal(statements[0].fingerprint, fingerprint);
  assert.equal(statements[0].author, seller);
  assert.equal(reputation(buyer, result.trades, reviews).score, 4);
  const { entries } = reputation(seller, result.trades, reviews);
  assert.equal(entries[0].review.reply, '谢谢');
  assert.equal(entries[0].trade.amount, price);
  assert.equal(JSON.stringify(result).includes(secret), false);
});

test('SQLite 跨连接可见且重复报价只写一次，关闭重开后记录保留', t => {
  const dir = mkdtempSync(join(tmpdir(), 'community-'));
  const open = () => new DatabaseSync(join(dir, 'board.db'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = open();
  let b;
  try {
    b = open();
    const first = createBoard(a), second = createBoard(b);
    first.post({ type: 'demand', buyer: 'A', title: '客流' });
    const demandId = second.read().demands[0].id;
    const offer = { type: 'offer', demandId, listingId: 'L', seller: 'B' };
    second.post(offer);
    assert.throws(() => first.post(offer), /已提交/);
  } finally {
    b?.close();
    a.close();
  }
  const db = open();
  try {
    const { demands, offers } = createBoard(db).read();
    assert.equal(demands[0].title, '客流');
    assert.equal(offers.length, 1);
    assert.equal(offers[0].demandId, demands[0].id);
  } finally {
    db.close();
  }
});
