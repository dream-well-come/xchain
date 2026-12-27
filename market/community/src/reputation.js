import { isConfirmed, peerOf, nonblank } from './trade.js';
export { isConfirmed, peerOf };
export const canReview = trade => isConfirmed(trade) && trade.delivered === true;

// 仅用于展示。同一交易对手的每笔成交分别计分，重复导入的同一笔只计一次。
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
    if (!entry || entry.review || !canReview(entry.trade) || review.author !== peerOf(entry.trade, did)) continue;
    if (!nonblank(review.id) || reviewIds.has(review.id) || !nonblank(review.text)) continue;
    if (!Number.isInteger(review.score) || review.score < 1 || review.score > 5) continue;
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
