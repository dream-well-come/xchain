import { demandOpen, responsesFor } from './community.js';
import { resaleLookup } from './rights.js';
import { nonblank, peerOf } from './trade.js';

// 只保存本人已看过的订单状态和响应编号。禁用浏览器存储时仍可在本页使用。
export function createNotifications() {
  const memory = new Map();
  return function notifications(s, read = {}) {
    const key = 'ds:seen:' + s.did;
    let seen = memory.get(key);
    if (!seen) {
      try {
        const saved = localStorage.getItem(key);
        if (saved) seen = new Map(JSON.parse(saved));
      } catch { /* 存储不可用或记录损坏 */ }
    }
    const first = !seen;
    seen ??= new Map();
    const previous = seen.size;
    const listings = new Map(s.listings.map(l => [l.id, l]));
    const byListing = new Map(), byDemand = new Map(), orders = new Set();
    const unreadOrders = new Set();
    let plaza = 0, demands = 0;
    for (const t of s.trades) {
      if (!nonblank(t.id) || !peerOf(t, s.did) || orders.has(t.id)) continue;
      const id = 'order:' + t.id;
      const version = t.status + (t.delivered ? ':delivered' : '') +
        (t.fundingPending ? (t.termsTxId ? ':anchor' : ':funding') : '') +
        (t.fundingPending && t.fundingHeight > 0 && t.buyer === s.did ? ':funded' : '') +
        (t.cloudStatus === 'sent' || (t.cloudStatus === 'requested' && t.seller === s.did) ? ':cloud' : '') +
        (t.cloudStatus === 'sent' && t.buyer === s.did && t.cloudRevision > 0 ? ':' + t.cloudRevision : '') +
        (t.resultFingerprint ? ':result' : t.inputReceived ? ':input' : '') +
        (t.accountNotice ? ':account' : '') + (t.refundNotice ? ':refund' : '') +
        (t.reviewClosed ? ':revealed' : t.reviewUntil ? ':review' : '') +
        (t.issueReported ? ':issue' : '') + (t.disclosureRisk ? ':disclosed' : '');
      orders.add(t.id);
      // 初次使用时不把历史交付、取消和退款当成新交易。
      const finished = !t.issueReported && ((t.status === 'confirmed' && t.delivered) ||
        (!t.disclosureRisk && ['failed', 'refunded'].includes(t.status)));
      if (read.trades || read.tradeId === t.id || (first && finished)) seen.set(id, version);
      if (seen.get(id) === version) continue;
      unreadOrders.add(t.id);
      const l = listings.get(t.listingId);
      if (t.seller === s.did && l?.seller === s.did && l.active !== false) {
        byListing.set(l.id, (byListing.get(l.id) ?? 0) + 1);
        plaza++;
      }
    }
    const groups = Map.groupBy(s.offers, o => o.demandId);
    let rights;
    for (const d of s.demands) {
      const offers = groups.get(d.id);
      if (!offers || d.buyer !== s.did || !demandOpen(s, d)) continue;
      rights ??= resaleLookup(s, listings);
      for (const l of responsesFor({ offers, chain: s.chain }, d, listings, rights)) {
        const id = JSON.stringify([d.id, l.id]);
        if (read.demandId === d.id) seen.set(id, true);
        if (seen.has(id)) continue;
        byDemand.set(d.id, (byDemand.get(d.id) ?? 0) + 1);
        demands++;
      }
    }
    if (first || read.trades || read.tradeId || seen.size !== previous) {
      try { localStorage.setItem(key, JSON.stringify([...seen])); }
      catch { memory.set(key, seen); }
    }
    return { plaza, demands, trades: unreadOrders.size, unreadOrders, byListing, byDemand };
  };
}
