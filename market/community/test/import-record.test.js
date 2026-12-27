import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createBoard } from '../src/board.js';
import { createCommunity } from '../src/community.js';

const did = 'ab'.repeat(32), txId = 'cd'.repeat(32), fingerprint = 'dataset-v1:' + '01'.repeat(32);
const input = { type: 'list', actor: did, fingerprint, importTxId: txId, title: ' 经验包 ', summary: '脱敏摘录',
  price: '1000000', license: 'use', mode: 'bundle', delivery: 'key' };
const sha256 = text => createHash('sha256').update(text).digest('hex');

function setup(t, importRecord) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const state = { did, chain: { minimum: '4000', identityStatus: 'active' },
    assets: [{ owner: did, fingerprint, title: '原资产', tags: ['经验'], level: 'processed' }],
    listings: [], trades: [], identities: [], reviews: [], statements: [] };
  const submit = t.mock.fn();
  t.after(() => assert.equal(submit.mock.callCount(), 0));
  const api = createCommunity({ snapshot: () => state, board: createBoard(db), submit, importRecord });
  return { state, api };
}

test('外部挂单与 Python community/1 正文向量一致，样本独立保存，撤块后不可读取', async t => {
  const info = { rate: 10, unit: '行', count: 1, total: 10 };
  const sample = { ...info, text: '仅公开这一行' };
  const { state, api } = setup(t, (record, context, id) => {
    assert.equal(id, txId);
    const fields = Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]));
    const body = JSON.stringify({ record: fields, schema: 'community/1' });
    assert.equal(sha256(body), '1bf1897f7761065acbc4eb64e3e2e38a5d2e6adac0bbe3aed305e00a44cdb55a');
    assert.deepEqual(context, { sample: { ...info, hash: sha256(sample.text) } });
    state.listings.push({ ...record, ...context, id });
    return { status: 'confirmed', txId: id };
  });
  assert.deepEqual(await api.execute({ ...input, seller: '冒名', private: '私有', sample }), { status: 'confirmed', txId });
  assert.equal(state.assets[0].title, '原资产');
  assert.deepEqual((await api.read()).listings[0].sample, info);
  assert.deepEqual(await api.readSample(txId), sample);
  state.listings[0].active = false;
  await assert.rejects(api.readSample(txId), /没有可查看的样本/);
});

test('外部编号和挂单条件必须全部有效，错误不能回退到普通发布', async t => {
  const attach = t.mock.fn();
  const { state, api } = setup(t, attach);
  for (const importTxId of [null, undefined, '', 0, txId.toUpperCase(), txId.slice(1), [txId]]) {
    await assert.rejects(api.execute({ ...input, importTxId }), /外部交易编号/);
  }
  for (const change of [{ type: 'editListing' }, { type: 'retryRecord' }, { listingId: txId }, { replaces: txId },
    { actor: txId }, { fingerprint: 'sha256:' + txId }, { price: '1' }, { mode: 'perUse' }, { sample: {} }]) {
    await assert.rejects(api.execute({ ...input, ...change }));
  }
  state.chain.identityStatus = 'recovering';
  await assert.rejects(api.execute(input), /身份待核实/);
  assert.equal(attach.mock.callCount(), 0);
  await assert.rejects(setup(t).api.execute(input), /未接入/);
});

test('外部挂单只承认宿主返回的原交易确认凭证，失败不重发', async t => {
  const receipts = [{ status: 'confirmed', txId: did }, { status: 'pending', txId }];
  const { api } = setup(t, () => {
    if (receipts.length) return receipts.shift();
    throw new Error('DATA 不匹配');
  });
  await assert.rejects(api.execute(input), /凭证/);
  await assert.rejects(api.execute(input), /凭证/);
  await assert.rejects(api.execute(input), /DATA/);
});
