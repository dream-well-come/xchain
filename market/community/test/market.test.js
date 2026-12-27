import test from 'node:test';
import assert from 'node:assert/strict';
import { marketValue } from '../src/market.js';

const asset = { fingerprint: 'mine' };
const terms = { mode: 'bundle', license: 'use', delivery: 'key' };
const listing = (id, extra) => ({ id, seller: 'S', fingerprint: id, ...terms, price: '120', ...extra });
const sale = (id, listingId, extra) => ({ id, listingId, txId: 'tx-' + id, status: 'confirmed',
  height: 10, index: 1, seller: 'S', buyer: 'B', amount: '90', ...extra });
const demand = (id, extra) => ({ id, buyer: 'B', deliveries: ['key'], expiresAt: 2000, budget: '340', ...extra });
const one = amount => ({ count: 1, median: amount, min: amount, max: amount });
const empty = { count: 0 };
const evaluate = (listings, trades, demands = [], ids = listings.map(l => l.id), wanted = demands.map(d => d.id)) =>
  marketValue({ did: 'me', listings, trades, demands }, asset, terms, ids, wanted, 1000);

test('仅统计主题与条款均匹配的外部样本，失效挂单只贡献历史成交', () => {
  const rows = [listing('new'), listing('old', { active: false }), listing('mine'),
    listing('myOther', { seller: 'me' }), listing('otherTopic'), listing('pay', { mode: 'perUse' }),
    listing('result', { delivery: 'result' }), listing('resell', { license: 'resell' })];
  const ids = rows.map(l => l.id).filter(id => id !== 'otherTopic');
  const trades = rows.slice(1).map(l => sale(l.id, l.id, { seller: l.seller }));
  const result = evaluate(rows, trades, [demand('a'), demand('b')], ids, ['a']);
  assert.deepEqual(result, { sales: one('90'), asks: one('120'), budgets: one('340') });
  assert.deepEqual(evaluate(rows, trades, [], []), { sales: empty, asks: empty, budgets: empty });
});

test('逐笔使用已确认成交金额，按成交编号和交易哈希去重，拒绝矛盾的条款或卖家', () => {
  const first = sale('a', '1');
  const trades = [first, first, { ...first, id: 'aliased' }, { ...first, txId: 'changed' },
    sale('b', '1', { ...terms, amount: '97' }), sale('c', '1', { amount: '89' }),
    ...[{ delivery: 'result' }, { mode: 'perUse' }, { license: 'train' }, { seller: 'X' },
      { status: 'pending' }, { status: 'failed' }, { amount: '0' }, { amount: 42 }]
      .map((extra, i) => sale(String(i), '1', extra))];
  const result = evaluate([listing('1')], trades);
  assert.deepEqual(result.sales, { count: 3, min: '89', median: '90', max: '97' });
});

test('预算只含接受当前交付方式、开放且非本人发布的需求', () => {
  const demands = [demand('expired', { expiresAt: 1000 }), demand('own', { buyer: 'me' }),
    demand('other', { deliveries: ['result'] }), demand('pending'), demand('done'),
    demand('broken', { deliveries: null }), demand('invalid-expiry', { expiresAt: '5000' }),
    demand('retry', { deliveries: ['result', 'key'] }), demand('bad', { budget: '0' })];
  const trades = ['pending', 'confirmed', 'failed'].map((status, i) =>
    sale(String(i), '1', { status, demandId: ['pending', 'done', 'retry'][i] }));
  assert.deepEqual(evaluate([], trades, demands).budgets, one('340'));
});

test('偶数中位数取整，超出安全整数范围仍保持精度，不把错误金额当作零', () => {
  const prices = ['9007199254740995', '9007199254740992', '', '0', '01', '-1', '2.5', 2, null];
  const rows = prices.map((price, i) => listing(String(i), { price }));
  assert.deepEqual(evaluate(rows, []).asks, {
    count: 2, min: '9007199254740992', median: '9007199254740993', max: '9007199254740995',
  });
});
