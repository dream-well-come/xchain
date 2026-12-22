import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtures } from '../demo/fixtures.js';
import { createNotifications } from '../src/notifications.js';

test('仅对自己的未截止需求按有效挂单计数，已读独立于总数和其他需求', () => {
  const notices = createNotifications(), s = fixtures();
  const [a, , , b] = s.demands;
  const [one, , two] = s.listings;
  s.did = a.buyer;
  const offer = (d, l) => ({ demandId: d.id, listingId: l.id, seller: l.seller });
  s.offers.push(offer(a, one), offer(a, one), offer(a, two), offer(b, two),
    offer(b, one), offer(s.demands[2], two), { ...offer(b, s.listings[3]), seller: 'wrong' });
  assert.equal(notices(s).demands, 3);
  assert.deepEqual([...notices(s, { demandId: a.id }).byDemand], [[b.id, 1]]);
  s.offers.push(offer(a, s.listings[5]));
  assert.equal(notices(s).demands, 2);
  two.active = false;
  assert.equal(notices(s).demands, 1);
  s.trades.push({ buyer: s.did, demandId: a.id, status: 'pending' });
  assert.equal(notices(s).demands, 0);
  assert.equal(notices(s).trades, 0);
  s.trades.at(-1).status = 'refunded';
  assert.equal(notices(s).demands, 1);
  a.expiresAt = 1;
  assert.equal(notices(s).demands, 0);
});

test('同一挂单按订单去重，按身份记录已读，交易进度改变后重新提示', () => {
  const notices = createNotifications(), s = fixtures();
  const [l] = s.listings;
  s.did = l.seller;
  const t = { id: 'A', listingId: l.id, seller: s.did, buyer: 'b', status: 'ordered' };
  s.trades.push(t, t, { ...t, id: 'B', buyer: 'b2' }, { ...t, id: 'C', buyer: s.did },
    { ...t, id: 'D', seller: 'unrelated' });
  assert.equal(notices(s).trades, 2);
  assert.equal(notices(s).byListing.get(l.id), 2);
  assert.equal(notices(s, { trades: true }).plaza, 0);
  assert.equal(notices({ ...s, did: 'b2' }).trades, 1);
  t.prepared = true;
  assert.equal(notices(s).trades, 0);
  t.inputReceived = true;
  assert.equal(notices(s).trades, 1);
  assert.equal(notices(s, { tradeId: t.id }).trades, 0);
  t.resultFingerprint = 'sha256:' + 'a'.repeat(64);
  assert.equal(notices(s).trades, 1);
  assert.equal(notices(s, { tradeId: t.id }).trades, 0);
  t.accountNotice = '需核对原收款账户';
  assert.equal(notices(s).trades, 1);
  assert.equal(notices(s, { tradeId: t.id }).trades, 0);
  t.status = 'locked';
  assert.equal(notices(s).trades, 1);
  t.status = 'confirmed';
  assert.equal(notices(s).trades, 1);
  assert.equal(notices(s, { trades: true }).trades, 0);
  t.issueReported = true;
  assert.equal(notices(s).trades, 1);
  assert.equal(notices(s, { trades: true }).trades, 0);
  l.active = false;
  t.delivered = true;
  assert.equal(notices(s).trades, 1);
  assert.equal(notices(s).plaza, 0);
});

test('首次不提示已完成的历史订单，后续新完成、撤块和退款状态提示双方', () => {
  const notices = createNotifications(), s = fixtures();
  const [t] = s.trades;
  s.did = t.buyer;
  s.trades.push({ ...t, id: 'cancelled', status: 'failed' }, { ...t, id: 'old', status: 'refunded' });
  assert.equal(notices(s).trades, 0);
  s.trades.push({ ...t, id: 'new' });
  t.status = 'detached';
  assert.equal(notices(s).trades, 2);
  assert.equal(notices(s).plaza, 0);
  notices(s, { trades: true });
  t.status = 'refunded';
  assert.equal(notices(s).trades, 1);
});
