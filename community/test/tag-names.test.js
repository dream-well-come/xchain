import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTag, splitTags, tagAliases, tagKey, uniqueTags } from '../src/tag-names.js';
import { prepare } from '../src/community.js';
import { createDemo } from '../demo/adapter.js';

test('全角、空白、大小写和已知别名按键去重，显示第一个名称', () => {
  assert.equal(normalizeTag('　ＡＩ   Research\t数据  '), 'AI Research 数据');
  assert.equal(tagKey('　ＡＩ　Research '), 'ai research');
  assert.equal(tagKey('电子商务'), tagKey('电商'));
  assert.deepEqual(tagAliases('电子商务'), ['电商', '电子商务']);
  assert.deepEqual(tagAliases('电商'), tagAliases('电子商务'));
  assert.deepEqual(tagAliases(' ＡＩ '), ['ai']);
  assert.deepEqual(tagAliases(''), []);
  assert.notEqual(tagKey('餐饮'), tagKey('餐饮点评'));
  assert.deepEqual(splitTags('餐饮行业，餐饮、餐饮业, , AI  Lab、ai lab,零售业，零售、'),
    ['餐饮行业', 'AI Lab', '零售业']);
  assert.deepEqual(uniqueTags(['', '  ', 'ＡＩ', 'AI', '商品', '商品图像']), ['AI', '商品', '商品图像']);
});

const actor = 'did:demo:alex';
const demand = { type: 'demand', actor, title: '门店', summary: '销售额', budget: '500',
  deliveries: ['key'], expiresAt: Date.now() + 3600000 };
const asset = { type: 'asset', actor, title: '门店', summary: '销售额', level: 'raw',
  fingerprint: 'sha256:' + 'ab'.repeat(32) };

test('服务端复核资产与需求的可选标签，拒绝无效条目和超限数组', () => {
  for (const input of [asset, demand]) {
    const checked = data => {
      const { asset, post } = prepare({ did: actor, assets: [] }, data);
      return (asset ?? post).tags;
    };
    assert.deepEqual(checked(input), []);
    assert.deepEqual(checked({ ...input, tags: [' ＡI ', 'ai', '零售行业', '零售'] }), ['AI', '零售行业']);
    const max = Array.from({ length: 8 }, (_, i) => '中'.repeat(19) + i);
    assert.deepEqual(checked({ ...input, tags: max }), max);
    for (const tags of [null, '餐饮', {}, [undefined], [''], ['　'], [1], [['餐饮']], Array(1),
      ['a，b'], ['a、b'], ['a,b'], ['a'.repeat(21)], ['㍿'.repeat(6)], Array(9).fill('餐饮')]) {
      assert.throws(() => checked({ ...input, tags }), /标签/);
    }
  }
});

test('需求标签跨身份读取，保留用户确认的名称，屏蔽私有草稿', async t => {
  const demo = createDemo();
  t.after(demo.close);
  const buyer = demo.forUser(actor);
  await buyer.execute({ ...demand, tags: ['电子商务', '电商', 'MyTag'], suggestion: '未确认' });
  const seller = demo.forUser('did:demo:lab');
  const record = (await seller.read()).demands[0];
  assert.deepEqual(record.tags, ['电子商务', 'MyTag']);
  assert.equal('suggestion' in record, false);
  record.tags.push('改动');
  assert.deepEqual((await buyer.read()).demands[0].tags, ['电子商务', 'MyTag']);
});

test('挂单可单独指定或清空标签，默认继承资产并忽略通用 tags 字段', async t => {
  const demo = createDemo();
  t.after(demo.close);
  const service = demo.forUser(actor);
  const { fingerprint, tags } = (await service.read()).assets[0];
  const listing = { actor, type: 'list', fingerprint, tags: ['忽略'], price: '8000',
    summary: '说明', license: 'use', delivery: 'key', mode: 'bundle' };
  for (const bad of [null, ['a,b'], [''], '零售', Array(9).fill('a')]) {
    await assert.rejects(service.execute({ ...listing, listingTags: bad }), /标签/);
  }
  for (const [listingTags, expected] of [[['ＡI', 'ai', '零售'], ['AI', '零售']], [[], []], [undefined, tags]]) {
    await service.execute({ ...listing, listingTags });
    const state = await service.read();
    assert.deepEqual(state.listings[0].tags, expected);
    assert.deepEqual(state.assets[0].tags, tags);
  }
});
