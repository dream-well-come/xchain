import assert from 'node:assert/strict';
import test from 'node:test';
import { candidates, match, semanticMatch } from '../src/match.js';
import { render } from '../src/views.js';
import { fixtures } from '../demo/fixtures.js';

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
  assert.deepEqual(ids('预算 0.000015'), ['a', 'b', 'c']);
  assert.deepEqual(ids('最低预算 0.0000062，最高预算 0.000015 测试币'), ['b', 'c']);
  assert.deepEqual(ids('预算不超过 0.000005'), ['a']);
  assert.deepEqual(ids('预算 0'), []);
  assert.deepEqual(ids('零售 预算不低于 0.00000501'), []);
});

test('价格、价位和预算以测试币为默认单位，最多八位小数，兼容明确写聪的旧查询', () => {
  for (const query of ['0.00000620测试币', '预算：０．０００００６２ 测试币以内',
    '价位≤0.0000062', '最高价格0.0000062', '620聪', '预算 620 聪']) {
    assert.deepEqual(ids(query), ['a','c'],query);
  }
  const rows = ['1','99999999','100000000','100000001','150000000000','2100000000000000']
    .map(budget => ({ title:'销售',budget }));
  assert.deepEqual(match(rows, '最低价 1'),rows.slice(2));
  assert.deepEqual(match(rows, '预算 1 以上，最高价 1 测试币'),rows.slice(2,3));
  assert.deepEqual(match(rows, '1.00000001 测试币以上'),rows.slice(3));
  assert.deepEqual(match(rows, '预算 1,500.0 测试币'),rows.slice(0,5));
  assert.deepEqual(match(rows, '价格 0.00000001'),rows.slice(0,1));
  assert.deepEqual(match(rows, '预算>=21000000.00000000'),rows.slice(-1));
});

test('日期、版本号、评分和样本数量不触发金额筛选，普通数字保留在关键词中', () => {
  for (const query of ['2025', '2025-12-26', '2025/12/26', '2025.12.26', '1.5',
    '销售额 1,500', '预算 2025 年', '预算2025-12-26', '最近 3 个月', 'v1.2.0',
    '评分 4.5 以上', '至少 10 条记录', '不超过 5 年', '点击率 >= 10%']) {
    assert.deepEqual(candidates(listings, query), {items:listings,text:query},query);
  }
  const r = candidates(listings, '2025 华东，价位 0.000015 测试币');
  assert.equal(r.text,'2025 华东');
  assert.deepEqual(r.items,listings.slice(0,3));
});

test('错误金额不截断、不舍入、不放宽筛选', () => {
  for (const query of ['预算 1.000000001', '预算 1e3', '价格 -1 测试币', '价位 01.5',
    '1,00 测试币', '1.5 聪', '预算 21000000.00000001', '最低预算 0.000000001 测试币']) {
    assert.deepEqual(candidates(listings,query).items,[],query);
  }
});

test('两个广场的预算示例使用测试币，可直接按示例筛选', () => {
  const state = fixtures();
  state.did = state.identities[0].did;
  state.chain = { minimum:'3827', height:3000, team:true, isolated:false };
  for (const tab of ['plaza','demands']) {
    const page = render(state,{tab, query:''});
    assert.match(page, /placeholder="输入关键词或预算，如 0\.00003827 测试币"/);
    if (tab === 'demands') {
      const example = '预算 0.00003827 测试币 以上';
      assert.ok(page.includes('data-id="'+example+'"'));
      const needs = [{budget:'3826'}, {budget:'3827'}];
      assert.deepEqual(match(needs, example), needs.slice(1));
    }
  }
});

test('需求按预算过滤，超出安全整数范围时仍精确', () => {
  const demands = ['999', '1000', '9007199254740992', '9007199254740993']
    .map(budget => ({ title: '销售需求', budget }));
  assert.deepEqual(match(demands, '预算 0.00001 以上的需求有哪些？'), demands.slice(1));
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
  const query = '饭店顾客评论，预算 0.000015 测试币';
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
  assert.deepEqual(await semanticMatch(needs, '预算 9007199254740993 聪以上的需求有哪些？', embed),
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
