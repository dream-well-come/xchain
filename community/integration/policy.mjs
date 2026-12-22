import assert from 'node:assert/strict';
import { fixtures } from '../demo/fixtures.js';
import { sdk, signed, transfer, anchor } from './contract.mjs';

// 每次使用同一枚成熟输入，只提交给 testmempoolaccept，不广播。
export async function checkPolicy(rpc, coin, receiver, client) {
  async function probe(label, ...outputs) {
    const tx = signed(coin, outputs);
    const [result] = await rpc.call('testmempoolaccept', [tx.toHex()]);
    assert.equal(result.txid, tx.txid(), label + ' 返回了其他交易');
    assert.equal(typeof result.allowed, 'boolean', label + ' 缺少准入判定');
    return result.allowed ? 'accepted' : result['reject-reason']?.replace(/^\d+:\s*/, '');
  }

  const limits = [581, 582, 3828, 3829];
  const boundary = {}, samples = {}, opReturn = {};
  for (const n of limits) boundary[n] = await probe(n + ' 聪', transfer(receiver, n));
  const dust = limits.find(n => boundary[n] === 'accepted');
  assert.ok(dust === 582 || dust === 3829, '未识别的 P2PQH 转发策略 ' + JSON.stringify(boundary));
  for (const n of limits) assert.equal(boundary[n], n < dust ? 'dust' : 'accepted', n + ' 聪边界不符');

  for (const { id, price } of fixtures().listings) {
    const status = await probe(id, transfer(receiver, price));
    assert.equal(status, BigInt(price) < dust ? 'dust' : 'accepted', id + ' 挂单价格 ' + price + ' 聪');
    samples[price] = status;
  }

  for (const n of [223, 224]) {
    const script = sdk.concatBytes(Uint8Array.of(0x6a), sdk.pushData(new Uint8Array(n - 3)));
    assert.equal(script.length, n);
    opReturn[n] = await probe('OP_RETURN ' + n, sdk.txOut({ value: 0n, script }));
    assert.equal(opReturn[n], n === 223 ? 'accepted' : 'oversize-op-return', 'OP_RETURN 脚本 ' + n + ' 字节');
  }

  const plainWithoutCommission = await probe('无抽佣普通转账', transfer(receiver, 100000n));
  assert.equal(plainWithoutCommission, 'accepted', '无抽佣普通转账应可转发');
  const smallCommission = await probe('小额分账', transfer(receiver, 99922n), transfer(client, 78n));
  assert.equal(smallCommission, 'dust');
  // 此时链上只有 coinbase，不存在指向该 ID 的成交。节点不理解业务评价规则。
  const orphanReview = await probe('无成交评价', anchor({ type: 'review', tradeId: '00'.repeat(32),
    author: coin.key.address, score: 5, text: '不存在的交易' }));
  assert.equal(orphanReview, 'accepted');
  return { dust, boundary, samples, opReturn, plainWithoutCommission, smallCommission, orphanReview };
}
