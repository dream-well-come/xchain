import assert from 'node:assert/strict';
import test from 'node:test';
import { linkFile, inputContext, resultId, prepareInput } from '../src/delivery.js';
import { deliveryURL } from '../src/source.js';
import { fingerprintOf } from '../src/fingerprint.js';
import { orderOf, pendingSales } from '../src/transfer.js';
import { digest } from '../src/vault.js';
import { createDemo } from '../demo/adapter.js';

test('开放链接保留网盘片段、查询参数和仓库路径，地址和同文本文件不共用指纹', async () => {
  const text = 'https://github.com/a/b/blob/main/part?rev=9&w=2#dataset';
  const { file, fingerprint } = await linkFile('  ' + text + ' ');
  assert.equal(await file.text(), text);
  assert.equal(fingerprint, 'link-v1:' + await digest('DataSovereign/link-v1\0' + text));
  assert.notEqual(fingerprint.split(':')[1], (await fingerprintOf(file)).slice(7));
  assert.notEqual((await linkFile(text + '2')).fingerprint, fingerprint);
  for (const value of [null, 'http://a.example.com', 'file:///private/a', 'javascript:1', 'https://localhost',
    'https://x.local/a','https://a.internal', 'https://127.0.0.1/', 'https://[::1]/', 'https://u:p@a.example.com',
    text + ' a', text + '\nq', text + 'a'.repeat(2048)]) assert.throws(() => deliveryURL(value), /HTTPS|过长/);
});

test('下单不提交文件正文，附件仅结果单可选，空文件和超限文件不能创建订单', async () => {
  const listing = { delivery:'result', seller:'S' };
  const input = { actor:'B', analysis:'统计', buyerFile:new File(['private-text'], 'data.csv') };
  const save = await prepareInput(input, listing);
  assert.deepEqual(input, { actor:'B', analysis:'统计', inputFingerprint:'sha256:' + await digest('private-text') });
  await assert.rejects(save(), /订单编号/);
  await assert.rejects(prepareInput({ ...input, buyerFile:new File([], 'empty') }, listing), /为空/);
  await assert.rejects(prepareInput({ ...input, buyerFile:{ name:'large', size:2 ** 31 + 1 } }, listing), /2 GiB/);
  await assert.rejects(prepareInput({ ...input, buyerFile:new File(['x'], 'source') }, { delivery:'key' }), /结果订单/);
  assert.equal(await prepareInput({ analysis:'无附件' }, listing), undefined);
});

test('输入、等待、结果三个阶段独立绑定，结果单不参与批量发送或回退到卖家原件', () => {
  const listing = { id:'L', seller:'S', price:'100', delivery:'result', license:'use', mode:'bundle',
    fingerprint:'sha256:' + 'a'.repeat(64) };
  const t = { ...listing, id:'T', listingId:'L', buyer:'B', amount:'100', lockFee:'1', settleFee:'1',
    commission:'0', sellerNet:'100', network:'xctest2', status:'ordered', inputFingerprint:'sha256:' + 'b'.repeat(64) };
  const state = { did:'S', listings:[listing], trades:[t] };
  const order = () => orderOf(state,'T');
  const original = order();
  assert.ok(original.input);
  assert.equal(original.context, inputContext(t));
  assert.equal(original.listing.fingerprint, t.inputFingerprint);
  assert.notEqual(original.context, inputContext({ ...t, id:'other' }));
  t.resultFingerprint = 'sha256:' + 'c'.repeat(64);
  assert.throws(order, /输入或结果/);
  t.inputReceived = true;
  assert.equal(order().sourceId, resultId(t));
  assert.notEqual(original.context, order().context);
  assert.equal(order().listing.fingerprint, t.resultFingerprint);
  assert.deepEqual(pendingSales(state), []);
  t.resultFingerprint = t.fingerprint;
  assert.throws(order, /输入或结果/);
  delete t.resultFingerprint;
  delete t.inputFingerprint;
  assert.ok(order().waiting);
  t.status = 'confirmed';
  assert.throws(order, /输入或结果/);
});

test('无附件结果单允许卖方直接准备，禁止重复下单、代选结果、替换及提前锁款', async t => {
  const demo = createDemo();
  t.after(demo.close);
  const seller = demo.forUser(), buyer = demo.forUser('did:demo:lab');
  const S = (await seller.read()).did, B = (await buyer.read()).did;
  const fingerprint = 'sha256:' + 'e'.repeat(64);
  await seller.execute({ actor:S, type:'asset', fingerprint, title:'数据', summary:'说明', level:'raw' });
  await seller.execute({ actor:S, type:'list', fingerprint, summary:'分析', mode:'bundle', license:'use', delivery:'result', price:'123' });
  const listingId = (await buyer.read()).listings[0].id;
  const intent = { actor:B, type:'buy', listingId, price:'123', analysis:'分析' };
  const { orderId:tradeId, txId } = await buyer.execute(intent);
  await assert.rejects(buyer.execute(intent), /已有订单/);
  const send = (did, action, resultFingerprint) => demo.transfer(did, { tradeId, txId, fingerprint, action, resultFingerprint, digest:'1'.repeat(64) });
  const fp = 'sha256:' + 'f'.repeat(64);
  assert.throws(() => send(B, 'lock'));
  assert.throws(() => send(B, 'prepareResult', fp));
  assert.throws(() => send(S, 'prepareResult', fingerprint));
  assert.equal(send(S, 'prepareResult', fp).resultFingerprint, fp);
  assert.throws(() => send(S, 'prepareResult', 'sha256:' + '1'.repeat(64)));
  assert.equal(send(B, 'lock').status, 'locked');
  assert.throws(() => send(S, 'cancel'));
});
