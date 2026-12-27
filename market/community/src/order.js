export const validTime = t => Number.isSafeInteger(t) && t > 0 && t <= 8640000000000000;
export const promoted = (item, now) => validTime(item.promotedUntil) && item.promotedUntil > now;

// 同值保留传入顺序。老快照没有发布时间时排在有时间的记录之后。
function byDate(a, b, ascending) {
  const left = validTime(a.publishedAt), right = validTime(b.publishedAt);
  if (!left || !right) return Number(right) - Number(left);
  return ascending ? a.publishedAt - b.publishedAt : b.publishedAt - a.publishedAt;
}

// 只调整已筛选结果的展示顺序，保留检索分数和原始快照。
export function orderRows(rows, { tab, sort = 'default', query, asset, ranking }, now = Date.now()) {
  const demand = tab === 'demands';
  return rows.toSorted((a, b) => {
    if (sort === 'amountAsc' || sort === 'amountDesc') {
      const x = BigInt(demand ? a.budget : a.price), y = BigInt(demand ? b.budget : b.price);
      if (x !== y) return (x < y ? -1 : 1) * (sort === 'amountAsc' ? 1 : -1);
    }
    if (demand && sort === 'ending') return a.expiresAt - b.expiresAt;
    if (sort === 'default') {
      const boost = demand ? 0 : Number(promoted(b, now)) - Number(promoted(a, now));
      if (boost || query || asset || ranking) return boost;
    }
    return byDate(a, b, sort === 'oldest');
  });
}
