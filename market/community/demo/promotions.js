// 演示用的内存扣费记录，所有会话共用。只模拟已支付回执，不涉及真实钱包或交易。
export function demoPromotions(listings) {
  const plan = { price: '100', durationMs: 86400000, demo: true };
  const receipts = new Map();
  const active = new Map();
  return {
    read: () => ({ plan, orders: [...active.values()] }),
    purchase(order) {
      const { requestId, listingId, seller, price, durationMs } = order;
      const previous = receipts.get(requestId);
      if (previous) {
        if (previous.listingId !== listingId || previous.seller !== seller) throw new Error('推广请求编号已使用');
        return previous;
      }
      const listing = listings.find(l => l.id === listingId);
      if (!listing || listing.seller !== seller || listing.active === false) throw new Error('该挂单已失效');
      if (price !== plan.price || durationMs !== plan.durationMs) throw new Error('推广价格或时长已变化');
      const now = Date.now();
      if (active.get(listingId)?.promotedUntil > now) throw new Error('该挂单已在推广中');
      const receipt = { ...order, status: 'paid', promotedUntil: now + durationMs };
      receipts.set(requestId, receipt);
      active.set(listingId, receipt);
      return receipt;
    },
  };
}
