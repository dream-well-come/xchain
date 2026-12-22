import test from 'node:test';
import assert from 'node:assert/strict';
import { tagIndex, findTags } from '../src/tag-picker.js';
import { available, tagStats, tagLibrary, paginate, semanticTags, directTags } from '../src/tags.js';
import { render, browseRows } from '../src/views.js';
import { fixtures } from '../demo/fixtures.js';

test('所有位置的标签都计数，单记录别名去重，交集内按共现数排序', () => {
  const rows = [
    { tags: ['餐饮行业', '客流', '餐饮', '华东'] },
    { tags: ['AI', '客流', '餐饮业'] },
    { tags: ['ai', '华东', '餐饮'] }, { tags: ['客流'] }, {},
  ];
  const { items, choices } = tagStats(rows);
  assert.equal(items.length, 5);
  assert.deepEqual(choices.map(t => [t.key, t.count]), [['餐饮', 3], ['客流', 3], ['华东', 2], ['ai', 2]]);
  const filtered = tagStats(rows, ['餐饮', '客流']);
  assert.deepEqual(filtered.items, rows.slice(0, 2));
  assert.deepEqual(filtered.choices.map(t => t.name), ['华东', 'AI']);
  assert.deepEqual(tagStats(rows, ['餐饮', 'AI', '客流']).items, [rows[1]]);
  assert.equal(tagStats(rows, ['无']).items.length, 0);
});

test('按广场统计有效记录，已接单、过期和下架的记录不影响共享词库', () => {
  const s = fixtures();
  s.demands[0].expiresAt = 0;
  s.trades.push({ demandId: 'd2', buyer: s.demands[1].buyer, status: 'pending' });
  s.listings[1].active = false;
  assert.deepEqual(available(s, 'demands').map(d => d.id), ['d3', 'd4']);
  assert.equal(available(s, 'plaza').length, 5);
  assert.equal(tagLibrary(s).some(t => t.name === '餐饮'), false);
  assert.equal(tagLibrary(s).find(t => t.name === '零售').count, 2);
  assert.deepEqual(browseRows(s, { tab: 'plaza', query: '零售 预算1100聪' }).map(r => r.id), ['l6']);
  s.trades.at(-1).status = 'failed';
  assert.deepEqual(directTags(tagLibrary(s), '餐饮业').map(t => t.name), ['餐饮']);
});

test('文字、全拼、简拼、英文及别名检索，按拼音首字母或 # 分组', () => {
  const index = tagIndex(tagStats([{tags: ['重庆银行', '华东零售', 'ＡI Finance', '3D', '电子商务', '火星']}]).choices);
  const names = (query, group) => findTags(index, query, group).map(t => t.name);
  for (const q of ['HDLS', '华东', 'huadong ling shou']) assert.deepEqual(names(q), ['华东零售']);
  for (const q of ['电商', 'dianshang','dzsw']) assert.deepEqual(names(q), ['电子商务']);
  assert.deepEqual(names('ai FIN'), ['AI Finance']);
  assert.deepEqual(names('cqyh', 'C'), ['重庆银行']);
  assert.deepEqual(names('零售', 'Z'), []);
  assert.deepEqual(names('', '#'), ['3D']);
});

test('一万标签文字检索覆盖尾项，页面和 AI 候选数量有界', async () => {
  const s = fixtures();
  s.did = s.identities[0].did;
  s.listings = Array.from({length: 10000}, (_, i) => ({ ...s.listings[0], id: String(i), tags: ['类别' + i] }));
  s.listings.at(-1).tags = ['微观经济学'];
  const { choices } = tagStats(s.listings);
  const index = tagIndex(choices);
  assert.equal(findTags(index, 'wgjjx')[0].name, '微观经济学');
  assert.equal(paginate(index, 999, 36).rows.length, 28);
  const html = render(s, { tab: 'plaza', query: '', selected: [] });
  assert.match(html, /<h1>数据广场<\/h1>/);
  assert.match(html, /aria-label="搜索数据广场"/);
  assert.equal(html.match(/class="card"/g).length, 24);
  assert.equal(html.match(/data-action="category"/g).length, 9);
  assert.match(html, /10000 条挂单/);
  const result = await semanticTags(choices, '微观', 'bge-small-zh-v1.5', async texts => {
    assert(texts.length <= 65);
    return texts.map(t => t.includes('微观') ? [1, 0] : [0, 1]);
  });
  assert.equal(result[0].name, '微观经济学');
  assert.deepEqual(await semanticTags(choices, '微观', '', assert.fail), []);
});
