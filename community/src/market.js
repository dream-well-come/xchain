import { demandOpen } from './community.js';
import { isConfirmed, nonblank } from './trade.js';

function stats(values) {
  const amounts = values.filter(v => typeof v === 'string' && /^[1-9]\d*$/.test(v))
    .map(BigInt).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const count = amounts.length;
  if (!count) return { count };
  const mid = Math.floor(count / 2);
  const median = count % 2 ? amounts[mid] : (amounts[mid - 1] + amounts[mid]) / 2n;
  return { count, median: String(median), min: String(amounts[0]), max: String(amounts.at(-1)) };
}

// 主题相关性由社区匹配模块判断。成交、在售报价和需求预算各自统计。
export function marketValue(state, asset, terms, listingIds, demandIds, now = Date.now()) {
  const sameTerms = row => row.mode === terms.mode && row.license === terms.license && row.delivery === terms.delivery;
  const selected = new Set(listingIds);
  const listings = new Map();
  for (const l of state.listings) {
    if (selected.has(l.id) && nonblank(l.id) && nonblank(l.seller) && l.seller !== state.did &&
        nonblank(l.fingerprint) && l.fingerprint !== asset.fingerprint && sameTerms(l)) listings.set(l.id, l);
  }
  const asks = [...listings.values()].filter(l => l.active !== false).map(l => l.price);

  // 失效的挂单仍可作为历史成交依据。未附成交条款时使用对应的不可变挂单版本。
  const sales = new Map(), txIds = new Set();
  for (const trade of state.trades) {
    const listing = listings.get(trade.listingId);
    if (!listing || trade.seller !== listing.seller || !isConfirmed(trade) || !sameTerms({ ...listing, ...trade })) continue;
    if (sales.has(trade.id) || txIds.has(trade.txId)) continue;
    sales.set(trade.id, trade.amount);
    txIds.add(trade.txId);
  }

  const wanted = new Set(demandIds), budgets = new Map();
  for (const d of state.demands) {
    if (!wanted.has(d.id) || !nonblank(d.id) || !nonblank(d.buyer) || d.buyer === state.did) continue;
    if (!Array.isArray(d.deliveries) || !d.deliveries.includes(terms.delivery)) continue;
    if (Number.isSafeInteger(d.expiresAt) && demandOpen(state, d, now)) budgets.set(d.id, d.budget);
  }
  return { sales: stats([...sales.values()]), asks: stats(asks), budgets: stats([...budgets.values()]) };
}
