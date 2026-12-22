import assert from 'node:assert/strict';
import test from 'node:test';
import { match, semanticMatch } from '../src/match.js';

const listings = Object.freeze([
  { id: 'a', title: '商圈客流记录', tags: ['零售'], summary: '覆盖华东商圈', price: '500' },
  { id: 'b', title: '2025 华东便利店销售明细', tags: ['结构化'], price: '1500' },
  { id: 'c', title: '餐饮门店点评语料', tags: ['NLP'], summary: '文本数据', price: '620' },
  { id: 'd', title: '便利店销售报表', tags: ['华东'], price: '1501' },
]);
const ids = query => match(listings, query).map(item => item.id);

test('按标题、标签、摘要匹配并排序，不改变输入', () => {
  assert.deepEqual(ids('华东'), ['b', 'd', 'a']);
  assert.deepEqual(ids('华东区便利店销售数据，预算 1,500 聪'), ['b', 'a']);
  assert.deepEqual(ids('餐饮点评语料'), ['c']);
  assert.deepEqual(ids('ＮＬＰ'), ['c']);
  assert.deepEqual(ids('2025'), ['b']);
  assert.deepEqual(ids('火星地表数据'), []);
  assert.deepEqual(ids('   '), ['a', 'b', 'c', 'd']);
  assert.equal(match(listings, '零售')[0], listings[0]);
});

test('预算边界包含等值，支持同时设置上下限', () => {
  assert.deepEqual(ids('预算 1500'), ['a', 'b', 'c']);
  assert.deepEqual(ids('最低预算 620，最高预算 1500'), ['b', 'c']);
  assert.deepEqual(ids('预算不超过 500'), ['a']);
  assert.deepEqual(ids('预算 0'), []);
  assert.deepEqual(ids('零售 预算不低于 501'), []);
});

test('需求按预算过滤，超出安全整数范围时仍精确', () => {
  const demands = ['999', '1000', '9007199254740992', '9007199254740993']
    .map(budget => ({ title: '销售需求', budget }));
  assert.deepEqual(match(demands, '预算 1000 以上的需求有哪些？'), demands.slice(1));
  assert.deepEqual(match(demands, '至少 9007199254740993 聪'), demands.slice(3));
  assert.deepEqual(match([{ title: '销售数据' }], '预算 1000'), []);
});

test('语义近义词可跨字面匹配，先按预算过滤，仅发送公开文本', async () => {
  const items = listings.map(row => ({ ...row, seller: '隐私', fingerprint: '私密', raw: '原文' }));
  const embed = async texts => {
    assert.deepEqual(texts, [
      '饭店顾客评论', '商圈客流记录。零售。覆盖华东商圈',
      '2025 华东便利店销售明细。结构化', '餐饮门店点评语料。NLP。文本数据',
    ]);
    return [new Float32Array([1, 0]), [0, 1], [0.6, 0.8], [0.8, 0.6]];
  };
  const query = '饭店顾客评论，预算 1,500 聪';
  assert.deepEqual(await semanticMatch(items, query, embed, { threshold: 0.6 }),
    [{ id: 'c', score: 0.8 }, { id: 'b', score: 0.6 }]);
  assert.deepEqual(await semanticMatch(items, query, embed, { threshold: 0.9 }), []);
  assert.deepEqual(await semanticMatch(items, query, embed, { threshold: 0.5, gap: 0.1 }), [{ id: 'c', score: 0.8 }]);
});

test('资产说明中的价格不限制需求，英文可单独设置阈值', async () => {
  const asset = { title: '销售', tags: ['门店'], summary: '价格 20 聪', fingerprint: 'PRIVATE' };
  assert.deepEqual(match(listings, '', asset).map(i => i.id), ['b', 'c', 'd']);
  const embed = inputs => {
    assert.equal(inputs[0], '销售 门店 价格 20 聪');
    return [[1, 0], [1, 0]];
  };
  assert.deepEqual(await semanticMatch(listings.slice(0, 1), '销售', embed, { asset }), [{ id: 'a', score: 1 }]);
  const english = await semanticMatch(listings.slice(0, 1), 'sales 预算 600 聪', () => [[1, 0], [0.8, 0.6]],
    { threshold: 0.88, nonHan: 0.79 });
  assert.equal(english.length, 1);
});

test('纯预算、空查询、无候选时不调用模型，不伪造分数', async () => {
  const needs = [{ id: 'x', title: '饮食', budget: '9007199254740992' },
    { id: 'y', title: '出行', budget: '9007199254740993' }];
  const embed = () => assert.fail('不应推理');
  assert.deepEqual(await semanticMatch(needs, '预算 9007199254740993 以上的需求有哪些？', embed),
    [{ id: 'y', score: null }]);
  assert.deepEqual(await semanticMatch(needs, ' ', embed), needs.map(({ id }) => ({ id, score: null })));
  assert.deepEqual(await semanticMatch(needs, '旅游 预算 1000', embed), []);
});

test('无效向量及模型失败不应产生推荐', async () => {
  const items = listings.slice(0, 1);
  for (const vectors of [null, [], [[1]], [[], []], [[1], [1, 0]], [[1], [0]], [[1], [NaN]], [[2], [1]]]) {
    await assert.rejects(semanticMatch(items, '消费', async () => vectors), /单位向量/);
  }
  await assert.rejects(semanticMatch(items, '消费', async () => { throw new Error('模型不可用'); }), /模型不可用/);
});
