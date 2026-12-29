import { isConfirmed, peerOf, nonblank } from './trade.js';
export { isConfirmed, peerOf };
export const canReview = trade => isConfirmed(trade) &&
  (trade.delivered === true || trade.network === 'xctest2' && trade.delivered === false);
// 与 RC2 的 valid_review_marker 一致。补签收后保留原评价的未签收标记。
export const validReviewMarker = (trade, review) => trade.network !== 'xctest2' ||
  (Object.hasOwn(review, 'unaccepted') ? review.unaccepted === true : trade.delivered === true);
// 未签收时由买家开启互评期，卖家不能抢先启动倒计时。
export const canStartReview = (trade, did) => canReview(trade) && !!peerOf(trade, did) &&
  (trade.delivered || trade.buyer === did || Number.isSafeInteger(trade.reviewUntil) && trade.reviewUntil > 0);
export const validStars = score => Number.isInteger(score) && score >= 1 && score <= 5;

// 只传递已核验的整数统计。旧快照缺少成熟票和角色字段，只能显示历史综合分。
function stats(r, eligible, legacy = false) {
  if (!r) return;
  const result = {};
  const keys = ['trades','peers','reviews','reviewers','counted','reciprocal','returned','unknown','weight100'];
  if (!legacy) keys.push('matureCount','matureWeight100');
  for (const k of keys) {
    if (!Number.isSafeInteger(r[k]) || r[k] < 0) return;
    result[k] = r[k];
  }
  if (r.peers > r.trades || r.reviews > r.trades || r.reviewers > Math.min(r.reviews,r.peers)
      || r.counted > r.reviewers || r.weight100 > r.counted * 100 || r.weight100 < r.counted * 20
      || Math.max(r.reciprocal,r.returned + r.unknown) > r.trades) return;
  let mature = r.counted >= 2 && r.weight100 >= 100;
  if (!legacy) {
    if (r.matureCount > r.counted || r.matureWeight100 > r.matureCount * 100
        || r.matureWeight100 < r.matureCount * 20
        || r.weight100 !== r.matureWeight100 + 20 * (r.counted - r.matureCount)) return;
    mature = r.matureCount >= 2 && r.matureWeight100 >= 100;
    if (r.provisional !== (r.score100 != null && !mature)) return;
    result.provisional = r.provisional;
  }
  const { score100 } = r;
  if (score100 !== null && (!Number.isInteger(score100) || score100 < 100 || score100 > 500
      || !eligible || !r.counted || legacy && !mature)) return;
  return { ...result, score100 };
}

export function publicRating(identity, height) {
  const r = identity?.reputation;
  if (!r || !Number.isSafeInteger(height) || height < 0) return;
  const { firstHeight } = r;
  if (firstHeight !== null && (!Number.isSafeInteger(firstHeight) || firstHeight <= 0 || firstHeight > height)) return;
  const active = !!firstHeight && identity.status === 'active';
  const legacy = !('buyer' in r || 'seller' in r || 'provisional' in r);
  const all = stats(r, active, legacy);
  if (!all) return;
  if (legacy) return { ...all, firstHeight };
  const buyer = stats(r.buyer, active), seller = stats(r.seller, active);
  if (!buyer || !seller || buyer.trades + seller.trades !== all.trades
      || buyer.reviews + seller.reviews !== all.reviews) return;
  return { ...all, firstHeight, buyer, seller };
}

export const productRating = r => stats(r, true);

export function ratingInfo(s, did, role) {
  const all = publicRating(s.identities.find(i => i.did === did), s.chain?.height);
  if (!all) return { label: '历史待核', hint: '可核实的历史不足，建议先小额试单。' };
  const r = all[role] ? { ...all[role], firstHeight: all.firstHeight } : all;
  const age = r.firstHeight ? s.chain.height - r.firstHeight : null;
  const risk = r.returned || r.reciprocal;
  const label = risk ? '可能回流' : r.unknown || age == null ? '历史待核' : age < 144 ? '新身份' :
    r.score100 == null ? '样本较少' : '';
  const hint = risk ? '近期曾有双向成交或收款转回，建议先核对交易记录，小额试单。' :
    label || r.provisional ? '可核实的历史不足，建议先小额试单。' : '';
  return { r, age, label, hint, legacy: !all.buyer, score: r.score100 == null ? '' : (r.score100 / 100).toFixed(2) };
}

// 结清后逐条展示评价和回复。原金额均分仅用于无链演示，RC2 评分使用上面的聚合。
export function reputation(did, trades, reviews) {
  const history = new Map();
  const txIds = new Set();
  for (const trade of trades) {
    if (!isConfirmed(trade) || !peerOf(trade, did)) continue;
    if (history.has(trade.id) || txIds.has(trade.txId)) continue;
    history.set(trade.id, { trade });
    txIds.add(trade.txId);
  }

  const reviewIds = new Set();
  const peers = new Set();
  let total = 0n, weighted = 0n;
  for (const review of reviews) {
    const entry = history.get(review?.tradeId);
    if (!entry || Object.hasOwn(review, 'pendingUntil') || entry.review || !canReview(entry.trade) || review.author !== peerOf(entry.trade, did)) continue;
    if (!nonblank(review.id) || reviewIds.has(review.id) || !nonblank(review.text)) continue;
    if (!validReviewMarker(entry.trade, review) || !validStars(review.score)) continue;
    reviewIds.add(review.id);
    entry.review = review;
    peers.add(review.author);
    const amount = BigInt(entry.trade.amount);
    total += amount;
    weighted += amount * BigInt(review.score);
  }
  const entries = [...history.values()].filter(entry => entry.review)
    .sort((a, b) => b.trade.height - a.trade.height || b.trade.index - a.trade.index);
  const score = total ? Number((weighted * 100n + total / 2n) / total) / 100 : 0;
  return { score, counterparties: peers.size, tradeCount: history.size, entries };
}
