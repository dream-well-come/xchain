import test from 'node:test';
import assert from 'node:assert/strict';
import { orderRows } from '../src/order.js';
import { paginate, tagStats } from '../src/tags.js';

const rows = [
  { id: 'old', publishedAt: 10, price: '9007199254740993', promotedUntil: 100 },
  { id: 'legacy', price: '1' },
  { id: 'new', publishedAt: 30, price: '9007199254740992' },
  { id: 'mid', publishedAt: 20, price: '2', promotedUntil: 90 },
];
const ids = (params, now = 80) => orderRows(rows, { tab: 'plaza', ...params }, now).map(l => l.id);

test('综合排序区分搜索相关性和普通浏览，推广期间优先，过期恢复，不改原数组', () => {
  assert.deepEqual(ids({}), ['mid', 'old', 'new', 'legacy']);
  assert.deepEqual(ids({ query: '门店' }), ['old', 'mid', 'legacy', 'new']);
  assert.deepEqual(ids({}, 90), ['old', 'new', 'mid', 'legacy']);
  assert.deepEqual(ids({}, 100), ['new', 'mid', 'old', 'legacy']);
  assert.deepEqual(ids({ ranking: new Map() }, 100), ['old', 'legacy', 'new', 'mid']);
  assert.deepEqual(rows.map(l => l.id), ['old', 'legacy', 'new', 'mid']);
});

test('手动排序无推广加权，未知时间置后，聪使用整数精度', () => {
  assert.deepEqual(ids({ sort: 'newest' }), ['new', 'mid', 'old', 'legacy']);
  assert.deepEqual(ids({ sort: 'oldest' }), ['old', 'mid', 'new', 'legacy']);
  assert.deepEqual(ids({ sort: 'amountAsc' }), ['legacy', 'mid', 'new', 'old']);
  assert.deepEqual(ids({ sort: 'amountDesc' }), ['old', 'new', 'mid', 'legacy']);
  const demands = rows.map(l => ({ ...l, budget: l.price, expiresAt: 200 - (l.publishedAt || 0) }));
  const sorted = sort => orderRows(demands, { tab: 'demands', sort }, 80).map(d => d.id);
  assert.deepEqual(sorted('ending'), ['new', 'mid', 'old', 'legacy']);
  assert.deepEqual(sorted('amountAsc'), ['legacy', 'mid', 'new', 'old']);
  assert.deepEqual(sorted('default'), ['new', 'mid', 'old', 'legacy']);
});

test('只对标签交集内的结果排序，整批排序后再分页', () => {
  const all = Array.from({ length: 30 }, (_, i) => ({ id: i, tags: ['华东'], publishedAt: 100 - i, price: String(100 - i) }));
  all[29].promotedUntil = 110;
  all.push({ id: 'other', tags: ['其他'], price: '1', promotedUntil: 120 });
  const { items } = tagStats(all, ['华东']);
  for (const sort of ['default', 'amountAsc']) {
    const ordered = orderRows(items, { tab: 'plaza', sort }, 100);
    assert.equal(paginate(ordered, 0).rows[0].id, 29);
    assert.equal(paginate(ordered, 1).rows.length, 6);
  }
});
