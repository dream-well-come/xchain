import test from 'node:test';
import assert from 'node:assert/strict';
import { orderContext, sellerCachePlan } from '../src/rc2-package.js';
import { preparedId } from '../src/vault.js';

const order = { id: 'A', listingId: 'L', seller: 's', buyer: 'b', status: 'ordered', network: 'xctest2',
  fingerprint: 'sha256:' + 'a'.repeat(64), license: 'use', mode: 'bundle', amount: '1000000',
  lockFee: '50000', settleFee: '50000', sellerNet: '900000', commission: '100000' };
const claimed = { ...order, status: 'confirmed', settlement: 'claimed', lockHeight: 100, lockIndex: 1,
  lockTxId: '1'.repeat(64), lockBlockHash: '2'.repeat(64), txId: '3'.repeat(64), blockHash: '4'.repeat(64),
  height: 106, index: 1 };
const refunded = { ...claimed, status: 'refunded', settlement: 'refunded', height: 137 };
const cancelled = { ...order, status: 'failed' };
const plan = (...trades) => sellerCachePlan({ did: 's', trades });

test('卖家回收只针对本单，保留同挂单其他买家的续传副本，忽略买方和其他网络', () => {
  const other = { ...order, id: 'B', buyer: 'b2' };
  const { pending, closed } = plan(cancelled, other, { ...cancelled, seller: 'x', buyer: 's' },
    { ...cancelled, network: 'demo', id: 'C' }, { ...order, seller: 'x' });
  assert.deepEqual([...closed], [orderContext(order, order)]);
  assert.deepEqual([...pending], [[preparedId(orderContext(other, other)), other]]);
});

test('仅取消、有效领取或有效退款回收，未定、撤块或不完整凭证保留', () => {
  for (const t of [cancelled, claimed, refunded]) assert.equal(plan(t).closed.size, 1);
  for (const t of [{ ...cancelled, lockFee: null }, { ...claimed, blockHash: '' },
    { ...refunded, height: 136 }, { ...refunded, lockIndex: 0 }, { ...refunded, settlement: 'claimed' },
    { ...refunded, txId: refunded.lockTxId }]) assert.equal(plan(t).closed.size, 0);
  for (const status of ['ordered', 'pending', 'locked', 'expired', 'unknown', 'refundable', 'refundPending',
    'claimPending', 'detached', 'failed']) assert.equal(plan({ ...claimed, status }).closed.size, 0);
});
