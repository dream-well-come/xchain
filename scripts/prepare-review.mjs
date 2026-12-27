// 仅向空白隔离链写入合成资料。没有下单、付款和外部网络请求。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { datasetFile, fingerprintOf } from '../market/community/src/fingerprint.js';
import { extractSample } from '../market/community/src/extract-sample.js';

const local = 'http://127.0.0.1:4178/api/';
async function request(path, body) {
  const response = await fetch(local + path, {
    redirect: 'error', signal: AbortSignal.timeout(60_000),
    ...(body && {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'X-Demo-Did': body.actor },
    }),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error);
  return value;
}
async function example(path) {
  const contents = await readFile(new URL('../samples/' + path, import.meta.url));
  return new File([contents], path.split('/').at(-1), { type: 'text/csv' });
}

assert.equal((await request('chain-status')).mode, 'isolated', '只支持本机隔离链');
const state = await request('community');
assert.equal(state.chain?.isolated, true);
assert.ok(!state.listings.length && !state.demands.length && !state.trades.length &&
  !state.assets.length && !state.pendingRecords?.length, '该市场已有数据，已停止导入。');
assert.deepEqual(state.identities.map(i => i.name), ['测试卖家', '测试买家', '第二位买家']);
const [seller, buyer, other] = state.identities.map(i => i.did);
assert.equal(seller, state.did);

const traffic = await datasetFile(await Promise.all(['traffic/visits.csv', 'traffic/stores.csv'].map(example)));
const items = [
  [traffic, '商圈客流分时记录', '两家示例门店的分时进店人次和门店信息。可测试数据集直传和云盘密文交付。', ['客流', '商圈'], 'key', '500000'],
  [await example('reviews.csv'), '餐饮点评情感分析', '基于 10 条合成点评，按买方要求统计各菜系的正负面占比。仅交付分析结果。', ['餐饮', '文本'], 'result', '800000'],
  [await example('retail.csv'), '华东便利店月度销售表', '一家示例门店 2025 年 12 个月的饮料销售额。可查看样本、评估和接收 CSV 原件。', ['零售', '华东'], 'key', '1000000'],
];
for (const [file, title, description, tags, delivery, price] of items) {
  const fingerprint = await fingerprintOf(file, file === traffic ? 'dataset-v1' : 'sha256');
  const sample = await extractSample(file, fingerprint, 25);
  const summary = '合成数据 · ' + description;
  await request('community', { type: 'asset', actor: seller, fingerprint, title, summary, tags, level: 'processed' });
  const receipt = await request('community', { type: 'list', actor: seller, fingerprint, summary,
    price, license: 'use', mode: 'bundle', delivery, sample });
  assert.equal(receipt.status, 'saved');
  assert.match(receipt.listingId, /^[0-9a-f]{64}$/);
  assert.equal(receipt.txId, undefined);
  console.log('链下签名挂单已保存', title, sample.count + '/' + sample.total);
}
const expiresAt = Date.now() + 7 * 86_400_000;
for (const [actor, title, summary, budget, delivery, tags] of [
  [buyer, '华东便利店全年销售数据', '需要 2025 全年按门店和品类拆分的月度销售额。', '1500000', 'key', ['零售', '华东']],
  [other, '按菜系统计餐饮点评', '提供各菜系的点评总数及正负面占比。', '900000', 'result', ['餐饮', '文本']],
]) {
  await request('community', { type: 'demand', actor, title, summary: '验收示例 · ' + summary,
    budget, expiresAt, deliveries: [delivery], tags });
}
const fresh = await request('community');
assert.equal(fresh.listings.filter(l => l.sample?.rate === 25).length, 3);
assert.ok(fresh.listings.every(l => l.offchain));
assert.equal(fresh.chain.height, state.chain.height);
assert.equal(fresh.demands.length, 2);
assert.equal(fresh.trades.length, 0);
console.log('本机隔离链', fresh.chain.height, '· 3 条挂单，2 条需求，无订单');
