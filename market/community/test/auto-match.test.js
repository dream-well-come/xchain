import test from 'node:test';
import assert from 'node:assert/strict';
import { autoMatch, autoModel, match } from '../src/match.js';

const rows = [
  { id: 'a', title: '华东便利店销售明细', tags: ['零售'], price: '1000' },
  { id: 'b', title: '餐饮门店点评语料', tags: ['NLP'], price: '600' },
  { id: 'c', title: '华南商场客流', tags: ['客流'], price: '300' },
];
const bge = 'bge-small-zh-v1.5', e5 = 'multilingual-e5-small';

test('自动模式对金额、数字、单字、精确标题、标签和已命中短语保留关键词结果，不调用向量模型', async () => {
  for (const query of ['', '预算 0.00001 测试币以上的需求有哪些？', '2025', '店', '华东便利店销售明细',
    'ＮＬＰ', '华东便利店 预算 1,000 聪', '没有候选 价格 1 聪']) {
    const result = await autoMatch(rows, query, null, assert.fail);
    assert.deepEqual(result, { model: '', ranked: match(rows, query).map(({ id }) => ({ id, score: null })) });
  }
});

test('按内容语言选择单个向量模型，短词无字面命中也可找到近义词，预算先于语义召回', async () => {
  assert.equal(autoModel('预算 1500 聪'), '');
  assert.equal(autoModel('餐饮用户的消费评价'), bge);
  assert.equal(autoModel('餐厅 customer reviews'), e5);
  assert.equal(autoModel('飲食店のレビュー'), e5);
  for (const [topic, model] of [['口碑', bge], ['reviews', e5]]) {
    let calls = 0;
    const result = await autoMatch(rows, topic + ' 价格不超过 0.000006 测试币', null, (id, texts, task) => {
      calls++;
      assert.equal(id, model);
      assert.equal(task, 'search');
      assert.deepEqual(texts, [topic, '餐饮门店点评语料。NLP', '华南商场客流。客流']);
      return [[1, 0], [1, 0], [0, 1]];
    });
    assert.equal(calls, 1);
    assert.deepEqual(result, { model, ranked: [{ id: 'b', score: 1 }] });
  }
});

test('轻量版不加载缺少的向量权重，关键词结果和价格限制继续生效', async () => {
  const query = '想要了解门店顾客评分 最高价格 600 聪';
  const result = await autoMatch(rows, query, null, assert.fail, []);
  assert.equal(result.model, '');
  assert.deepEqual(result.ranked.map(x => x.id), ['b']);
});

test('完整关键词命中优先，语义补充后保留部分关键词结果，交集不重复', async () => {
  const items = [
    { id: 'all', title: '交易数据', summary: '华东 餐饮' },
    { id: 'partial', title: '华东' },
    { id: 'semantic', title: '上海饭店' },
    { id: 'both', title: '餐饮' },
  ];
  const result = await autoMatch(items, '华东 餐饮', null, () => [[1, 0], [0, 1], [0, 1], [1, 0], [1, 0]]);
  assert.deepEqual(result.ranked, [
    { id: 'all', score: null }, { id: 'semantic', score: 1 },
    { id: 'both', score: 1 }, { id: 'partial', score: null },
  ]);
});

test('匹配本人资产时说明中的金额不作筛选，模型故障由上层回退', async () => {
  const asset = { title: '门店评语', summary: '价格 10 聪', fingerprint: 'PRIVATE' };
  const result = await autoMatch(rows, asset.title, asset, (model, texts) => {
    assert.equal(model, bge);
    assert.equal(texts.length, 4);
    assert.equal(texts[0], '门店评语 价格 10 聪');
    return [[1, 0], [0, 1], [1, 0], [0, 1]];
  });
  assert.equal(result.ranked[0].id, 'b');
  await assert.rejects(autoMatch(rows, '餐厅口碑', null, () => { throw new Error('组件缺失'); }), /组件缺失/);
});
