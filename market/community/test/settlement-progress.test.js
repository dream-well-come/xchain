import test from 'node:test';
import assert from 'node:assert/strict';
import { render, settlementHint, tradeNotices } from '../src/views.js';
import { dialog } from '../src/dialogs.js';

const chain = { team: true, isolated: false, height: 4041 };
const trade = {
  id: 'T', listingId: 'L', network: 'xctest2', status: 'locked', buyer: 'b', seller: 's',
  delivery: 'key', mode: 'bundle', license: 'use', amount: '100000', commission: '0', sellerNet: '100000',
  lockFee: '50000', settleFee: '50000', lockHeight: 4041, firstClaim: 4047, lastClaim: 4077, firstRefund: 4078,
  lockTxId: '1'.repeat(64), lockBlockHash: '2'.repeat(64), lockIndex: 1,
};

function screens(t, height, did = 'b') {
  const state = { chain: { ...chain, height }, did, trades: [t], identities: [{ did: 'b' }, { did: 's' }],
    listings: [], demands: [], assets: [], reviews: [], offers: [], statements: [] };
  return [render(state, { tab: 'trades' }), dialog(state, 'trade', t.id)];
}

test('双方交易列表和详情按实际高度更新最早领取时间，区分领取截止和结清', () => {
  for (const did of ['b', 's']) {
    for (const height of [4041, 4044, 4046]) {
      for (const html of screens(trade, height, did)) {
        const blocks = trade.firstClaim - height;
        assert.ok(html.includes(`距最早可领取还有 ${blocks} 个区块，约 ${blocks * 2} 分钟`));
        for (const label of ['锁款 #4041', `当前 #${height}`, '最早领取 #4047']) assert.ok(html.includes(label));
        assert.ok(html.includes(`距离领取截止还有 ${trade.lastClaim - height} 个区块`));
        assert.match(html, /按每块 2 分钟估算，领取交易确认后卖家到账/);
        assert.doesNotMatch(html, /货款已结清|已到账|分钟后到账/);
      }
    }
  }
});

test('最早可入块前一块起可提交领取，已到领取期未提交、已提交及已确认分别展示', () => {
  const pending = { ...trade, status: 'claimPending' };
  for (const height of [4046, 4047, 4076]) {
    for (const html of screens(pending, height)) {
      assert.match(html, /等待链上确认，确认后卖家到账/);
      assert.doesNotMatch(html, /货款已结清|已到账|分钟/);
    }
  }
  for (const height of [4047, 4076]) {
    for (const html of screens(trade, height)) {
      assert.match(html, /已进入领取期，等待提交领取交易/);
      assert.doesNotMatch(html, /分钟后到账|货款已结清/);
    }
  }
  const confirmed = { ...trade, status: 'confirmed', settlement: 'claimed', height: 4047, index: 1,
    txId: '3'.repeat(64), blockHash: '4'.repeat(64) };
  for (const html of screens(confirmed, 4047)) {
    assert.match(html, /货款已结清 · 原件未核验/);
    assert.doesNotMatch(html, /settlement-progress|分钟后到账/);
  }
});

test('超过最后可入块高度、锁款未确认、回滚、超时、退款和异常均不预告到账', () => {
  for (const status of ['locked', 'claimPending']) {
    const html = tradeNotices({ ...trade, status }, { ...chain, height: 4077 });
    assert.match(html, /领取窗口已结束/);
    assert.doesNotMatch(html, /settlement-progress|分钟后到账/);
  }
  for (const status of ['ordered', 'pending', 'expired', 'detached', 'unknown', 'failed', 'refundable',
    'refundPending', 'refunded', 'confirmed', 'claimPending']) {
    assert.equal(settlementHint({ ...trade, status }, chain), '');
  }
});

test('未知或冲突的高度、不适用的网络不估时，保留原风险提示', () => {
  for (const change of [{ team: false }, { isolated: true }, { height: 4040 }, { height: '4042' }, { height: NaN }]) {
    assert.equal(settlementHint(trade, { ...chain, ...change }), '');
  }
  for (const change of [{ network: 'demo' }, { fundingPending: true }, { lockHeight: 0 }, { firstClaim: 4048 },
    { firstClaim: '<img>' }, { lastClaim: 4076 }, { lastClaim: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.equal(settlementHint({ ...trade, ...change }, chain), '');
  }
  const html = tradeNotices({ ...trade, status: 'detached', secretExposed: true }, chain);
  assert.match(html, /开包材料可能已公开/);
  assert.match(html, /距离领取截止还有 36 个区块/);
});
