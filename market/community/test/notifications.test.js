import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtures } from '../demo/fixtures.js';
import { createCommunity } from '../src/community.js';
import { createNotifications } from '../src/notifications.js';

test('错时交付在买家登记后提醒卖家，密文地址发送后提醒买家', () => {
  const notice = createNotifications(), trade = { id:'c', seller:'s', buyer:'b', status:'ordered' };
  const snapshot = did => ({did, trades:[trade], listings:[], offers:[], demands:[]});
  for (const did of ['s','b']) notice(snapshot(did), {trades:true});
  trade.cloudStatus = 'requested';
  assert.equal(notice(snapshot('s')).trades,1);
  assert.equal(notice(snapshot('b')).trades,0);
  notice(snapshot('s'), {trades:true});
  trade.cloudStatus = 'sent';
  assert.equal(notice(snapshot('b')).trades,1);
  assert.equal(notice(snapshot('s')).trades,0);
});

test('重发云盘密封包只提醒买家，升级前已读的原包和重复读取不重复提醒', async () => {
  const notice = createNotifications();
  const trade = { id:'cloud', seller:'s', buyer:'b', status:'ordered', cloudStatus:'sent' };
  const snapshot = did => createCommunity({
    snapshot: () => ({ did, trades:[trade], assets:[], listings:[], identities:[], statements:[], reviews:[] }),
    board: { read: () => ({ offers:[], demands:[] }) },
  }).read();
  for (const did of ['s','b']) notice(await snapshot(did), { trades:true });
  trade.cloudRevision = 0;
  assert.equal(notice(await snapshot('b')).trades, 0);
  for (const revision of [1,2]) {
    trade.cloudRevision = revision;
    const buyer = await snapshot('b'), seller = await snapshot('s');
    assert.equal(buyer.trades[0].cloudRevision, revision);
    assert.equal(seller.trades[0].cloudRevision, undefined);
    assert.equal((await snapshot('other')).trades[0].cloudRevision, undefined);
    assert.equal(notice(seller).trades, 0);
    assert.equal(notice(buyer).trades, 1);
    assert.equal(notice(buyer, { tradeId:trade.id }).trades, 0);
    assert.equal(notice(await snapshot('b')).trades, 0);
  }
});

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
  t.fundingPending = true;
  assert.equal(notices(s).trades, 1);
  assert.equal(notices(s, { tradeId: t.id }).trades, 0);
  t.termsTxId = 'a'.repeat(64);
  assert.equal(notices(s).trades, 1);
  assert.equal(notices(s, { tradeId: t.id }).trades, 0);
  t.status = 'locked';
  delete t.fundingPending;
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

test('原备款确认只提醒买家一次，其他区块推进不重复提醒', () => {
  const notices = createNotifications();
  const t = {id:'T', seller:'s', buyer:'b', status:'ordered', fundingPending:true, termsTxId:'a'.repeat(64), fundingHeight:0};
  const snapshot = did => ({did, trades:[t], listings:[], offers:[], demands:[]});
  for (const did of ['s','b']) notices(snapshot(did), {trades:true});
  t.fundingHeight = 120;
  assert.equal(notices(snapshot('b')).trades,1);
  assert.equal(notices(snapshot('s')).trades,0);
  assert.equal(notices(snapshot('b'), {tradeId:t.id}).trades,0);
  assert.equal(notices({...snapshot('b'),chain:{height:121}}).trades,0);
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

test('首评和揭晓各提醒一次，未读角标不依赖星级和评价正文', () => {
  const notices = createNotifications();
  const t = { id:'order', status:'confirmed', delivered:true, seller:'s', buyer:'b' };
  const s = { did:'s', trades:[t], offers:[], listings:[], demands:[] };
  assert.equal(notices(s).trades,0);
  t.reviewUntil = Date.now()+600000;
  assert.equal(notices(s).trades,1);
  assert.equal(notices(s,{trades:true}).trades,0);
  assert.equal(notices(s).trades,0);
  t.reviewClosed = true;
  assert.equal(notices(s).trades,1);
  assert.equal(notices(s,{tradeId:t.id}).trades,0);
  assert.equal(notices(s).trades,0);
});
