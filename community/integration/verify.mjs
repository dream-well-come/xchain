import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readdir } from 'node:fs/promises';
import { createBoard } from '../src/board.js';
import { readFile } from '../src/source.js';
import { assess } from '../src/assessment.js';
import { reputation } from '../src/reputation.js';
import { sdk } from './contract.mjs';
import { checkPolicy } from './policy.mjs';
import { marketHost } from './market-host.mjs';
import { withPrivateNodes } from './xcpriv.mjs';

async function checkExplorer(peerUrl, events) {
  const scanner = fileURLToPath(new URL('./scan.py', import.meta.url));
  const explorer = resolve(process.env.XCHAIN_SDK, '../../explorer');
  const { stdout } = await promisify(execFile)('python3', ['-I', '-B', scanner, explorer], {
    env: { PATH: process.env.PATH, XCHAIN_RPC: peerUrl }, timeout: 60000,
  });
  const found = JSON.parse(stdout);
  assert.deepEqual(found, events.map(({ id, block, height, index, record, did, fee }) => ({
    id, block, height, index, type: record.type, did, fee,
    digest: sdk.bytesToHex(sdk.sha256(Buffer.from(JSON.stringify(record)))),
  })));
  console.log('explorer: independent scan from genesis matched', found.length, 'records, authors, digests and fees');
}

async function sdkTests(url) {
  const cwd = resolve(process.env.XCHAIN_SDK, 'test');
  const files = (await readdir(cwd)).filter(f => f.endsWith('.test.js'));
  assert(files.includes('node.test.js'));
  const { stdout } = await promisify(execFile)(process.execPath, ['--test', '--test-reporter=tap', ...files], {
    cwd, env: { XCHAIN_RPC: url }, timeout: 180000,
  });
  assert.match(stdout, /# skipped 0\b/);
  assert.equal(stdout.match(/^ok \d+ - node:/gm)?.length, 3);
  console.log(stdout.split('\n').filter(line => /^# (tests|pass|fail|skipped) /.test(line)).join(' '));
}

const raw = Buffer.from('门店,销售额\nPRIVATE-SHOP-A,155\nPRIVATE-SHOP-B,245\n');
const sumTask = 'PRIVATE-TASK 统计销售额合计';
const countTask = 'PRIVATE-TASK 统计门店数';
const demoFile = bytes => new File([bytes], 'private.csv');

// 测试进程内模拟私密通道，实际加密、解密并校验指纹。没有实现跨设备传输或原子换钥。
function deliveryTest(fingerprint) {
  const key = randomBytes(32), iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(raw), cipher.final()]);
  const tag = cipher.getAuthTag();
  const received = [];
  let offline = true;
  async function deliver({ tradeId, delivery }, context) {
    if (delivery === 'key') {
      if (offline) {
        offline = false;
        throw new Error('模拟交付通道离线');
      }
      const decrypt = createDecipheriv('aes-256-gcm', key, iv);
      decrypt.setAuthTag(tag);
      const bytes = Buffer.concat([decrypt.update(ciphertext), decrypt.final()]);
      assert.equal((await readFile(demoFile(bytes))).fingerprint, fingerprint);
      assert.deepEqual(bytes, raw);
      received.push({ tradeId, fingerprint });
    } else {
      const rows = raw.toString().trim().split('\n').slice(1).map(row => row.split(','));
      assert([sumTask, countTask].includes(context.analysis));
      const result = context.analysis === sumTask ? rows.reduce((n, row) => n + Number(row[1]), 0)
        : new Set(rows.map(row => row[0])).size;
      received.push({ tradeId, result });
    }
  }
  return { deliver, received };
}

async function verify(nodes) {
  const { rpc, peer, sync, url } = nodes;
  const payWallet = new sdk.Wallet(randomBytes(64));
  const buyer = payWallet.key(0);
  const [seller, client, miner] = Array.from({ length: 3 }, () => new sdk.Wallet(randomBytes(64)).key(0));
  const keys = new Map([seller, buyer].map(key => [key.address, key]));
  const mine = n => rpc.call('generatetoaddress', n, miner.address);
  const info = await rpc.call('getblockchaininfo');
  console.log('network', info.chain, await rpc.call('getblockhash', 0));
  assert.equal(info.blocks, 0);
  await rpc.call('generatetoaddress', 1, seller.address);
  await rpc.call('generatetoaddress', 1, buyer.address);
  await mine(101);
  await sync();
  const [coin] = await rpc.findCoins([buyer]);
  const policy = await checkPolicy(rpc, coin, seller, client);
  console.log('policy', JSON.stringify(policy));
  // SDK 可以构建普通小额支付，但真实节点可能拒绝转发。直接复现演示挂单的价格。
  const low = payWallet.buildPayment({ coins: [coin], to: [{ address: seller.address, value: 78n }], change: buyer });
  await assert.rejects(rpc.sendRawTransaction(low), /dust/i);
  console.log('SDK 78 sat: signed, rejected by sendrawtransaction (dust)');
  assert.equal((await rpc.call('getrawmempool')).length, 0);

  using db = new DatabaseSync(':memory:');
  const source = await readFile(demoFile(raw));
  const { fingerprint } = source;
  const { deliver, received } = deliveryTest(fingerprint);
  const outputsOf = async id => sdk.Transaction.parse(await peer.call('getrawtransaction', id)).outputs;
  const expected = (key, value) => sdk.txOut({ script: key.script, value });
  const host = marketHost({ ...nodes, mine, board: createBoard(db), keys, client, deliver });
  const sell = host.service(seller.address), buy = host.service(buyer.address);
  const doSell = input => sell.execute({ actor: seller.address, ...input });
  const doBuy = input => buy.execute({ actor: buyer.address, ...input });
  async function confirm(result) {
    const { status, txId } = await result;
    assert.equal(status, 'pending');
    await host.confirm(txId);
    return txId;
  }

  const title = '华东便利店销售明细';
  const terms = { license: 'use', mode: 'bundle', delivery: 'key', price: '50000' };
  const asset = { fingerprint, level: 'raw', title, tags: ['华东', '零售'] };
  await doBuy({ type: 'demand', title: '华东便利店全年销售数据', summary: '按门店统计销售额', budget: '60000',
    tags: ['零售', '零售业', '华东'], expiresAt: Date.now() + 3600000, deliveries: ['key'] });
  assert.deepEqual((await sell.read()).demands[0].tags, ['零售', '华东']);
  const checks = new Set(['quality', 'safety', 'summary', 'match', 'value']);
  const report = await assess(await sell.read(), { source, asset, terms, checks });
  assert.equal(report.quality.count, 2);
  assert.equal(report.safety, 'clear');
  assert.equal(report.matches.length, 1);
  assert.equal(report.value.budgets.median, '60000');
  assert.equal(report.value.sales.count, 0);
  const demandId = report.matches[0].id;
  const summary = report.summary;
  await doSell({ type: 'asset', ...asset, summary });
  const list = { type: 'list', fingerprint, summary, listingTags: ['华东', '零售', '零售行业'], ...terms };
  const listingId = await confirm(doSell(list));
  assert.deepEqual((await buy.read()).listings[0].tags, ['华东', '零售']);
  await confirm(doSell({ type: 'statement', listingId, text: '本地测试样本' }));
  const offer = { listingId, demandId, price: terms.price };
  await doSell({ type: 'offer', ...offer });
  assert.equal((await buy.read()).offers.length, 1);
  const purchase = await doBuy({ type: 'buy', ...offer });
  const tradeId = purchase.txId;
  const delivery = { type: 'deliver', tradeId };
  const review = { type: 'review', tradeId, score: 5, text: '核验通过' };
  assert.equal((await sell.read()).trades[0].status, 'pending');
  await assert.rejects(doSell(delivery), /已确认/);
  await assert.rejects(doBuy(review), /已确认/);
  await confirm(purchase);
  const payment = host.events.at(-1);
  assert.deepEqual((await outputsOf(tradeId)).slice(0, -2), [
    expected(seller, 10000n), expected(seller, 45000n), expected(client, 5000n),
  ]);
  assert.equal((await sell.read()).trades[0].status, 'confirmed');
  // 仅在第二个本机临时节点撤销本轮最新块，检验不再交付；随后恢复同一块。
  await peer.call('invalidateblock', payment.block);
  assert.equal((await sell.read()).trades[0].status, 'pending');
  await assert.rejects(doSell(delivery), /已确认/);
  assert.equal(received.length, 0);
  await peer.call('reconsiderblock', payment.block);
  await sync();
  await assert.rejects(doSell(delivery), /交付通道离线/);
  const paid = (await sell.read()).trades[0];
  assert.equal(paid.status, 'confirmed');
  assert.equal(paid.delivered, false);
  assert.equal(received.length, 0);
  await doSell(delivery);
  assert.deepEqual(received, [{ tradeId, fingerprint }]);
  await assert.rejects(doSell(delivery), /已交付/);
  const reviewId = await confirm(doBuy(review));
  await assert.rejects(doBuy(review), /已评价/);
  const reply = { type: 'reply', reviewId, text: '感谢反馈' };
  await confirm(doSell(reply));
  await assert.rejects(doSell(reply), /一次/);
  await confirm(doSell({ ...review, score: 4, text: '已结算' }));
  console.log('bundle: matched, listed, offered, confirmed, rollback blocked delivery, restored, paid but offline, retried, decrypted, reviewed');

  // 同一买家连续两次购买结果，第二笔消费第一笔续挂的新输出。
  const perUse = { ...list, mode: 'perUse', delivery: 'result', price: '20000' };
  const recurring = await confirm(doSell(perUse));
  const [originalLock] = await outputsOf(recurring);
  assert.equal(originalLock.value, 10000n);
  for (const [analysis, result, score] of [[sumTask, 400, 3], [countTask, 2, 4]]) {
    const id = await confirm(doBuy({ type: 'buy', listingId: recurring, price: perUse.price, analysis }));
    assert.deepEqual((await outputsOf(id)).slice(0, -2), [originalLock, expected(seller, 20000n)]);
    await doSell({ type: 'deliver', tradeId: id });
    assert.deepEqual(received.at(-1), { tradeId: id, result });
    await confirm(doBuy({ ...review, tradeId: id, score }));
  }
  const state = await buy.read();
  assert.equal(state.trades.filter(t => t.delivered).length, 3);
  assert.equal(state.statements.length, 1);
  assert.equal(state.reviews.find(r => r.id === reviewId).reply, reply.text);
  assert.equal(received.length, 3);
  assert.equal(host.rejected.length, 7);
  const score = reputation(seller.address, state.trades, state.reviews);
  assert.equal(score.tradeCount, 3);
  assert.equal(score.score, 4.33);
  const last = host.events.at(-1);
  await peer.call('invalidateblock', last.block);
  const rolled = await sell.read();
  assert.equal(reputation(seller.address, rolled.trades, rolled.reviews).score, 4.43);
  await peer.call('reconsiderblock', last.block);
  await sync();
  const restored = await sell.read();
  assert.equal(reputation(seller.address, restored.trades, restored.reviews).score, 4.33);
  console.log('review rollback: 4.33 -> 4.43 -> 4.33');
  const other = await assess(state, { asset: { title, fingerprint: 'other' }, terms, checks: new Set(['value']) });
  assert.equal(other.value.sales.median, terms.price);
  for (const e of host.events) {
    const hex = await peer.call('getrawtransaction', e.id);
    for (const secret of ['PRIVATE-SHOP', 'PRIVATE-TASK', 'private.csv', demandId]) {
      assert(!hex.includes(Buffer.from(secret).toString('hex')));
      assert(!JSON.stringify(e.record).includes(secret));
    }
    console.log(JSON.stringify({ type: e.record.type, id: e.id, height: e.height, index: e.index, fee: e.fee,
      block: e.block, split: e.record.type === 'buy' ? e.contract.outputs.slice(1).map(o => String(o.value)) : undefined }));
  }
  console.log('rejected signed mispayments', JSON.stringify(host.rejected));
  console.log('perUse: two sales, results 400 and 2 by trade ID, reputation', score.score, 'observed median', other.value.sales.median);
  await checkExplorer(nodes.peerUrl, host.events);
  await sdkTests(url);
  console.log('same tip', await sync(), 'height', await peer.call('getblockcount'));
}

await withPrivateNodes(sdk, verify);
