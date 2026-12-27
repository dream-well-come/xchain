import test from 'node:test';
import assert from 'node:assert/strict';
import { digest, seal, unseal } from '../src/vault.js';
import { ephemeral, wrapKey } from '../src/transfer.js';
import { commitments, encryptOrder, openOrder, orderContext } from '../src/rc2-package.js';
import { createCommunity, demandOpen } from '../src/community.js';
import { isConfirmed } from '../src/trade.js';
import { purchasedFileLookup, resale } from '../src/rights.js';
import { fingerprintOf } from '../src/fingerprint.js';
import { reputation } from '../src/reputation.js';
import { marketValue } from '../src/market.js';

const file = new File(['零售,12\n'.repeat(500)], 'test.csv');
const listing = { id: 'l', seller: 's', price: '1000000', fingerprint: 'sha256:' + await digest(await file.arrayBuffer()),
  mode: 'bundle', license: 'use', delivery: 'key' };
const t = { ...listing, id: 'order', listingId: 'l', buyer: 'b', amount: listing.price,
  network: 'xctest2', commission: '0', sellerNet: listing.price, lockFee: '50000', settleFee: '50000' };
const order = { context: orderContext(t, listing), listing };

test('每单独立加密，错误私钥、错误秘密、换单与损坏的密文不能开包', async () => {
  const buyer = await ephemeral(), seller = await ephemeral(), other = await ephemeral();
  const { packet, details } = await encryptOrder(order, file, buyer.publicKey, 0);
  const second = await encryptOrder(order, file, buyer.publicKey, 0);
  assert.notEqual(packet.digest, second.packet.digest);
  assert.notEqual(details.secretHash, second.details.secretHash);
  assert.notEqual(details.factor, second.details.factor);
  assert.equal(second.details.sample, '');
  assert.equal(details.sample, '');
  await assert.rejects(encryptOrder(order, file, buyer.publicKey, -1));
  const key = await wrapKey(seller.privateKey, buyer.publicKey, order.context);
  const encrypted = await seal(key, order.context, new TextEncoder().encode(details.factor));
  const unwrap = async who => new TextDecoder().decode(await unseal(
    await wrapKey(who.privateKey, seller.publicKey, order.context), order.context, encrypted));
  assert.equal(await unwrap(buyer), details.factor);
  await assert.rejects(unwrap(other));
  const { secret, ...received } = details;
  const proof = await commitments(order.context, packet, received);
  assert.equal(proof.digest, await digest(packet.cipher));
  assert.ok(!JSON.stringify(proof).includes(details.factor));
  const changed = { listing, context: orderContext({ ...t, id: 'other' }, listing) };
  assert.notEqual((await commitments(changed.context, packet, received)).packageHash, proof.packageHash);
  await assert.rejects(openOrder(changed, packet, received, secret));
  await assert.rejects(openOrder(order, packet, received, second.details.secret));
  assert.deepEqual(await (await openOrder(order, packet, received, secret)).file.arrayBuffer(), await file.arrayBuffer());
  new Uint8Array(packet.cipher)[0] ^= 1;
  await assert.rejects(openOrder(order, packet, received, secret));
});

test('只将有效领取计入信誉和估值，撤块不能解除已签收原件的转售限制', () => {
  const trade = { ...t, status: 'confirmed', delivered: true, settlement: 'claimed', txId: '1'.repeat(64),
    blockHash: '2'.repeat(64), lockTxId: '3'.repeat(64), lockBlockHash: '4'.repeat(64),
    height: 112, index: 1, lockHeight: 106, lockIndex: 1 };
  const state = { did: 'b', trades: [trade], listings: [listing], demands: [] };
  const reviews = [{ id: 'r', tradeId: trade.id, author: 'b', text: '通过', score: 5 }];
  const check = valid => {
    assert.equal(isConfirmed(trade), valid);
    assert.equal(reputation('s', state.trades, reviews).score, valid ? 5 : 0);
    assert.equal(marketValue(state, {}, listing, ['l'], []).sales.count, Number(valid));
    assert.equal(resale(state, listing.fingerprint).blocked, true);
  };
  for (const patch of [{ lockIndex: undefined }, { settlement: 'locked' }, { txId: trade.lockTxId },
    { height: 111 }, { height: 143 }, { blockHash: '' }]) assert.equal(isConfirmed({ ...trade, ...patch }), false);
  check(true);
  trade.status = 'detached';
  check(false);
  trade.status = 'confirmed';
  trade.height = 142;
  check(true);
});

test('领取后即使未签收或后来退款仍须核对授权，单独有效的转售许可可放行', async () => {
  const trade = { ...t, status: 'confirmed', delivered: false, license: 'resell', settlement: 'claimed',
    txId: '1'.repeat(64), blockHash: '2'.repeat(64), lockTxId: '3'.repeat(64), lockBlockHash: '4'.repeat(64),
    height: 112, index: 1, lockHeight: 106, lockIndex: 1 };
  const state = { did: t.buyer, trades: [trade], listings: [] };
  assert.equal(resale(state, t.fingerprint).blocked, true);
  const permit = { ...trade, id: 'grant', delivered: true };
  trade.status = 'refunded';
  assert.equal(resale(state, t.fingerprint), null);
  trade.disclosureRisk = true;
  assert.equal(resale(state, t.fingerprint).blocked, true);
  assert.equal(await purchasedFileLookup(state)(file, await fingerprintOf(file, 'stream-v1')), t.fingerprint);
  trade.disclosureRisk = false;
  trade.claimHistory = [{ txId: trade.txId, blockHash: trade.blockHash }];
  assert.equal(resale(state, t.fingerprint).blocked, true);
  for (const trades of [[trade, permit], [permit, trade]]) {
    assert.equal(resale({ ...state, trades }, t.fingerprint).blocked, false);
  }
  trade.delivery = 'result';
  assert.equal(resale(state, t.fingerprint), null);
});

test('订单权限、历史领取和开包反馈只向双方披露白名单字段', async () => {
  const permissions = { claimant: 'A', refundSigner: 'B', refundDestination: 'C', refundController: 'D' };
  const seen = { txId: '1', lockTxId: '2', blockHash: '3', height: 123 };
  const trade = { ...t, issueReported: true, secretExposed: true, refundNotice: '请按原单签退', fundingFee: '50', maxTotal: '3000000',
    permissions: { ...permissions, refundKey: 'private' }, claimHistory: [{ ...seen, secret: 'private' }] };
  const state = { chain: { fundingFee: '50', identityStatus: 'conflict', identityNotice: '身份冲突' }, trades: [trade],
    listings: [listing], assets: [], identities: [{ did: 'b', status: 'conflict' }], reviews: [], statements: [], demands: [], offers: [] };
  const api = createCommunity({ snapshot: () => state, board: { read: () => state } });
  for (const did of ['b', 's']) {
    state.did = did;
    const s = await api.read(), [row] = s.trades;
    assert.deepEqual(s.chain, state.chain);
    assert.deepEqual(s.identities, state.identities);
    assert.deepEqual(row.permissions, permissions);
    assert.deepEqual(row.claimHistory, [seen]);
    assert.ok(row.disclosureRisk && row.issueReported);
    assert.equal(row.refundNotice, trade.refundNotice);
    assert.equal(row.fundingFee, trade.fundingFee);
    assert.equal(row.maxTotal, trade.maxTotal);
    assert.doesNotMatch(JSON.stringify(s), /private|secret|refundKey/i);
  }
  state.did = 'third';
  assert.doesNotMatch(JSON.stringify((await api.read()).trades),
    /issueReported|secret|disclosureRisk|permissions|refundNotice|fundingFee|maxTotal|claimHistory/);
});

test('退款或取消后释放未过期的需求，浏览器只收到公开字段', async () => {
  const demand = { id: 'd', buyer: 'b', expiresAt: 10 };
  const trade = { ...t, demandId: 'd', secret: 'private', sellerKey: 'private', factorHash: 'private' };
  for (const status of ['pending','locked','detached','unknown','refundPending','refunded','failed']) {
    trade.status = status;
    assert.equal(demandOpen({ trades: [trade] }, demand, 1), ['refunded','failed'].includes(status));
    assert.equal(demandOpen({ trades: [trade] }, demand, 10), false);
  }
  const service = createCommunity({
    snapshot: () => ({ did: 'b', chain: { height: 100, cookie: 'private' }, trades: [trade], assets: [],
      identities: [], reviews: [], listings: [listing], statements: [] }),
    board: { read: () => ({ demands: [demand], offers: [] }) },
  });
  assert.doesNotMatch(JSON.stringify(await service.read()), /private/);
});
