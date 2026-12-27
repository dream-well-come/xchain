import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fixtures } from '../demo/fixtures.js';
import { createBoard } from '../src/board.js';
import { createCommunity, prepare } from '../src/community.js';
import { MAX_SAMPLE_BYTES } from '../src/sample.js';
import { dialog } from '../src/dialogs.js';
import { render } from '../src/views.js';

const sample = { rate: 10, unit: '条', count: 2, total: 20, text: '列名\n样本原文\n<img onerror=alert(1)>' };
function setup() {
  const s = { ...fixtures(), did: 'did:demo:alex' };
  const fingerprint = 'sha256:' + '0'.repeat(64);
  s.assets[3].fingerprint = fingerprint;
  const input = { type: 'list', actor: s.did, ...s.listings[3], fingerprint };
  return { s, input };
}

test('原件抽样默认关闭，不再接收样例地址，不接受比例、数量和长度越界的样本', () => {
  const { s, input } = setup();
  const html = dialog(s, 'list');
  assert.match(html, /name="sampleRate"[^>]*disabled/);
  assert.doesNotMatch(html, /data-sample checked|sampleUrl|样例地址/);
  assert.deepEqual(Object.keys(prepare(s, input)), ['record']);
  assert.throws(() => prepare(s, { ...input, sampleUrl: 'https://example.com/public' }), /原件/);
  for (const change of [{ rate: 100 }, { rate: '10' }, { rate: 0 }, { unit: '人' }, { total: 0 },
    { total: 32 * 1024 ** 2 + 1, count: 3355443 },
    { count: 0 }, { count: 20 }, { text: '' }, { text: 'A'.repeat(MAX_SAMPLE_BYTES + 1) }]) {
    assert.throws(() => prepare(s, { ...input, sample: { ...sample, ...change } }));
  }
});

test('广场、详情、购买页只给样本入口，按挂单读取固定正文，资产和协议记录无正文', async t => {
  const { s, input } = setup();
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const board = createBoard(db);
  const api = createCommunity({
    snapshot: () => s, board,
    submit(record, context) {
      assert.deepEqual(record, prepare(s, input).record);
      assert.match(context.sample.hash, /^[a-f0-9]{64}$/);
      assert.ok(!('text' in context.sample));
      s.listings.unshift({ ...record, ...context, id: 'new' });
      return { status: 'confirmed', txId: 'new' };
    },
  });
  await api.execute({ ...input, sample: { ...sample, private: '禁止传递' } });
  s.did = 'did:demo:lab';
  const view = await api.read();
  assert.doesNotMatch(JSON.stringify(view), /样本原文|禁止传递|onerror/);
  assert.deepEqual(view.listings[0].sample, { rate: 10, unit: '条', count: 2, total: 20 });
  for (const html of [render(view, { tab: 'plaza' }), dialog(view, 'details', 'new'), dialog(view, 'buy', 'new')]) {
    assert.match(html, /data-action="sample" data-id="new".*查看样本 · 10%/);
    assert.doesNotMatch(html, /接收码|onerror/);
  }
  assert.deepEqual(await api.readSample('new'), sample);
  assert.deepEqual(await api.readSample('new'), sample);
  await assert.rejects(api.readSample(s.listings[0].sample.hash));
  await assert.rejects(api.readSample('l1'));
  db.prepare('UPDATE samples SET content=? WHERE hash=?').run('被替换的样本', s.listings[0].sample.hash);
  await assert.rejects(api.readSample('new'), /与挂单摘要不符/);
  s.listings[0].active = false;
  await assert.rejects(api.readSample('new'));
  assert.ok(!('sample' in (await api.read()).listings[0]));
});

test('忽略历史样例地址及无效元数据，样本不会作为超链接展示', async () => {
  const { s } = setup();
  s.listings[0].sampleUrl = 'https://example.org/';
  s.listings[1].sample = { rate: 5, hash: 'f'.repeat(64) };
  const view = await createCommunity({ snapshot: () => s, board: { read: () => s, sample() {} } }).read();
  assert.doesNotMatch(JSON.stringify(view.listings), /sampleUrl|sample"/);
  assert.doesNotMatch(render(view, { tab: 'plaza' }), /查看样本|example.org/);
});
