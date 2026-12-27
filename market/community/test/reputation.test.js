import test from 'node:test';
import assert from 'node:assert/strict';
import { isConfirmed, peerOf, reputation } from '../src/reputation.js';

const trade = (id, props = {}) => ({
  id, buyer: 'A', seller: 'B', amount: '100', status: 'confirmed', delivered: true,
  txId: 'tx-' + id, height: 20, index: 0, ...props,
});
const review = (tradeId, author, score) => ({
  id: tradeId + author, tradeId, author, score, text: '评价',
});

test('只接受已确认、可排序、有交易对手且成交金额有效的交易', () => {
  const t = trade('1');
  assert.equal(isConfirmed(t), true);
  assert.equal(peerOf(t, 'A'), 'B');
  assert.equal(peerOf(t, 'B'), 'A');
  assert.equal(peerOf(t, 'C'), undefined);
  assert.equal(isConfirmed(null), false);
  for (const invalid of [
    { id: '' }, { txId: ' ' }, { status: 'pending' }, { seller: 'A' }, { buyer: null },
    { index: -1 }, { index: 0.5 }, { height: 2 ** 53 }, { height: undefined },
    ...[0, 1, '', '0', '-1', '1.4', '1e2', ' 1'].map(amount => ({ amount })),
  ]) assert.equal(isConfirmed({ ...t, ...invalid }), false);
});

test('买卖互评按 DID 分开归属，忽略无效、重复、非当事人和未成交评价', () => {
  const t = trade('1'), r = review('1', 'A', 4);
  const trades = [t, { ...t, id: '2' }, { ...t, txId: 'other' }, trade('3', { status: 'pending' })];
  const reviews = [
    null, { ...r, text: ' ' }, ...[0, 6, 4.1, '4'].map(score => ({ ...r, score })),
    review('1', 'C', 1), review('3', 'A', 5), review('2', 'A', 2), r, r,
    { ...r, id: 'new', score: 1 }, review('1', 'B', 5),
  ];
  assert.deepEqual(reputation('B', trades, reviews), {
    score: 4, counterparties: 1, tradeCount: 1, entries: [{ trade: t, review: r }],
  });
  assert.equal(reputation('A', trades, reviews).score, 5);
  assert.deepEqual(reputation('A:agent', trades, reviews),
    { score: 0, counterparties: 0, tradeCount: 0, entries: [] });
});

test('同一对手反复成交、角色互换，逐笔按对方评价和成交金额计分', () => {
  const trades = [
    trade('3', { height: 21, amount: '300' }),
    trade('1'),
    trade('2', { buyer: 'B', seller: 'A', index: 1, amount: '200' }),
  ];
  const reviews = [review('2', 'A', 2), review('3', 'A', 5), review('1', 'B', 3)];
  // 第 1 笔只有 B 给 A 的评价，不能影响 B 的评分或计分金额。
  const result = reputation('B', trades, reviews);
  assert.equal(result.score, 3.8);
  assert.equal(result.tradeCount, 3);
  assert.equal(result.counterparties, 1);
  assert.equal(reputation('A', trades, reviews).score, 3);
  const all = reputation('B', trades, [...reviews, review('1', 'A', 1)]);
  assert.equal(all.score, 3.33);
  assert.deepEqual(all.entries.map(e => e.trade.id), ['3', '2', '1']);
});

test('未获评价的成交只计笔数，不同评价人各算一个交易对手', () => {
  const trades = [trade('1'), trade('2', { buyer: 'C', amount: '300' })];
  assert.deepEqual(reputation('B', trades, []), {
    score: 0, tradeCount: 2, counterparties: 0, entries: [],
  });
  const result = reputation('B', trades, [review('1', 'A', 1), review('2', 'C', 5)]);
  assert.equal(result.score, 4);
  assert.equal(result.counterparties, 2);
});

test('按最小单位精确加权，最终评分四舍五入到两位小数', () => {
  const reviews = [review('1', 'A', 1), review('2', 'C', 5)];
  // 真实结果略低于 1.005，转成浮点数再加权会丢失差异。
  const a = trade('1', { amount: '799000000000000001' });
  const c = trade('2', { buyer: 'C', index: 1, amount: '1000000000000000' });
  assert.equal(reputation('B', [a, c], reviews).score, 1);
  const tie = { ...a, amount: '799000000000000000' };
  assert.equal(reputation('B', [tie, c], reviews).score, 1.01);
});
