import test from 'node:test';
import assert from 'node:assert/strict';
import { createCommunity, prepare } from '../src/community.js';
import { createDemo } from '../demo/adapter.js';
import { createHash } from 'node:crypto';
import { fixtures } from '../demo/fixtures.js';

const actor = 'did:demo:alex', buyer = 'did:demo:lab';
const fingerprint = 'sha256:' + 'ab01'.repeat(16);
const input = { type: 'asset', actor, fingerprint, title: ' 客流统计 ', level: 'raw',
  summary: ' 商圈客流 ', tags: ['客流', ' 客流 ', '商圈'] };
const metadata = { owner: actor, fingerprint, title: '客流统计', level: 'raw', summary: '商圈客流', tags: ['客流', '商圈'] };
const saved = { status: 'saved' };

test('仅以当前身份保存指定元数据，不传递文件、链接、评估报告或触发上链', async () => {
  const state = { ...fixtures(), did: actor };
  const adapters = { snapshot: () => state, board: { read: () => state }, submit: () => assert.fail('不应广播') };
  const base = createCommunity(adapters);
  assert.equal((await base.read()).canSaveAsset, false);
  await assert.rejects(base.execute(input), /未接入/);
  const writes = [];
  const service = createCommunity({ ...adapters, saveAsset(data) {
    writes.push(data);
    state.assets.push(data);
  } });
  assert.equal((await service.read()).canSaveAsset, true);
  await assert.rejects(service.execute({ ...input, actor: buyer }), /身份/);
  assert.deepEqual(await service.execute({ ...input, owner: buyer, file: '私密', url: '私密', report: {} }), saved);
  (await service.read()).assets.at(-1).tags.push('篡改');
  assert.deepEqual(await service.execute({ ...input, summary: '新摘要' }), saved);
  assert.deepEqual(writes, [metadata]);
});

test('严格校验指纹、数据类型、名称、摘要及标签', () => {
  const state = { did: actor, assets: [] };
  for (const patch of [
    { fingerprint: fingerprint.toUpperCase() }, { fingerprint: fingerprint.slice(1) },
    { fingerprint: fingerprint + '0' }, { fingerprint: [fingerprint] }, { level: 'unknown' },
    { title: ' ' }, { title: 'a'.repeat(81) }, { summary: null }, { summary: 'b'.repeat(501) },
    { tags: null }, { tags: [''] }, { tags: [1] }, { tags: ['a'.repeat(21)] }, { tags: Array(9).fill('xx') },
  ]) assert.throws(() => prepare(state, { ...input, ...patch }));
  assert.deepEqual(prepare(state, { ...input, tags: [], level: 'processed' }).asset.tags, []);
});

test('跨实例并发按身份和指纹幂等保存，禁止同一身份覆盖既有记录', async t => {
  const demo = createDemo();
  t.after(demo.close);
  const a = demo.forUser(actor), b = demo.forUser(actor);
  const results = await Promise.allSettled([a.execute(input), b.execute(input), b.execute({ ...input, title: '冲突' })]);
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'fulfilled', 'rejected']);
  for (const patch of [{ level: 'processed' }, { tags: [] }, { title: '覆盖' }]) {
    await assert.rejects(a.execute({ ...input, ...patch }), /同指纹/);
  }
  assert.deepEqual(await demo.forUser(buyer).execute({ ...input, actor: buyer, title: '他人资产' }), saved);
  assert.deepEqual((await a.read()).assets.filter(a => a.fingerprint === fingerprint), [metadata]);
});

test('未登记不可发布，登记后仍由卖家确认挂单摘要和条款，买家可购买并交付', async t => {
  const demo = createDemo();
  t.after(demo.close);
  const sell = demo.forUser(actor), buy = demo.forUser(buyer);
  const list = { type: 'list', actor, fingerprint, title: '本次展示标题', tags: [], summary: '本次公开摘要',
    mode: 'bundle', license: 'use', delivery: 'key', price: '340' };
  await assert.rejects(sell.execute(list), /可发布资产/);
  await sell.execute(input);
  await assert.rejects(buy.execute({ ...list, actor: buyer }), /可发布资产/);
  await sell.execute(list);
  const listing = (await buy.read()).listings[0];
  assert.equal(listing.title, list.title);
  assert.deepEqual((await sell.read()).assets.find(a => a.fingerprint === fingerprint), metadata);
  assert.deepEqual(listing.tags, metadata.tags);
  assert.equal(listing.summary, list.summary);
  assert.equal(listing.fingerprint, fingerprint);
  await buy.execute({ actor: buyer, type: 'buy', listingId: listing.id, price: list.price });
  const trade = (await sell.read()).trades[0];
  assert.equal(trade.listingId, listing.id);
  assert.equal(trade.status, 'ordered');
  await assert.rejects(sell.execute({ type: 'deliver', actor, tradeId: trade.id }), /确认成交/);
  const binding = { tradeId: trade.id, txId: trade.txId, fingerprint, digest: 'b'.repeat(64) };
  const advance = (did, action, proof) => demo.transfer(did, { ...binding, action, proof });
  const receipt = 'a'.repeat(64);
  assert.throws(() => advance(actor, 'lock'));
  assert.throws(() => advance(actor, 'release', receipt));
  assert.throws(() => demo.transfer(buyer, { ...binding, action: 'lock', fingerprint: 'sha256:' + receipt }));
  assert.equal(advance(buyer, 'lock').status, 'locked');
  assert.throws(() => advance(buyer, 'accept', receipt));
  assert.throws(() => advance(buyer, 'cancel'));
  advance(actor, 'release', createHash('sha256').update(receipt).digest('hex'));
  advance(buyer, 'lock');
  assert.throws(() => advance(buyer, 'accept', 'c'.repeat(64)));
  assert.throws(() => advance(actor, 'accept', receipt));
  advance(buyer, 'accept', receipt);
  assert.throws(() => advance(buyer, 'accept', receipt));
  assert.equal((await buy.read()).trades[0].delivered, true);
});
