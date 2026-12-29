import { automaticOrder } from '../src/transfer.js';

// 双方都持有可用的本地资料再协商 WebRTC。就绪记录只在内存短暂存在，不能作为授权。
export function createPairing(now = Date.now) {
  const rooms = new Map();
  return (state, ready) => {
    if (!Array.isArray(ready) || ready.length > 64 ||
        ready.some(id => typeof id !== 'string' || !id || id.length > 128)) throw Error('无效的待传输订单');
    const time = now(), wanted = new Set(ready), matched = [];
    for (const [id, r] of rooms) if (Math.max(r.buyer,r.seller) <= time) rooms.delete(id);
    for (const t of state.trades) {
      if (!wanted.has(t.id)) continue;
      const order = automaticOrder(state, t);
      if (!order) continue;
      let entry = rooms.get(t.id);
      if (entry?.context !== order.context) {
        if (rooms.size >= 2048) continue;
        entry = {context:order.context,buyer:0,seller:0};
        rooms.set(t.id,entry);
      }
      entry[order.role] = time + 30000;
      if (entry.buyer > time && entry.seller > time) matched.push(t.id);
    }
    return matched;
  };
}
