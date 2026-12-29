import { createHash, randomUUID } from 'node:crypto';
import { automaticOrder, orderOf } from '../src/transfer.js';

const ttl = 130_000;
const invalid = () => { throw new Error('信令无效或已过期，请双方重新连接'); };

// 仅中转浏览器生成的单路数据通道描述，拒绝媒体轨道、额外字段和非 SDP 载荷。
export function description(sdp) {
  if (typeof sdp !== 'string' || sdp.length > 16384 || !/^v=0\r?\n/.test(sdp)
    || (sdp.match(/^m=/gm) ?? []).length !== 1
    || !/^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel\r?$/m.test(sdp)
    || !/^a=fingerprint:sha-256 (?:[0-9a-f]{2}:){31}[0-9a-f]{2}\r?$/im.test(sdp)
    || sdp.trimEnd().split(/\r?\n/).some(line => !/^(?:[vostmc]=|a=(?:candidate|end-of-candidates|ice-[\w-]+|fingerprint|setup|group|mid|msid-semantic|extmap-allow-mixed|sctp-port|max-message-size|sendrecv)(?:[: ]|$))/.test(line))) invalid();
  return sdp;
}

export function createSignals(now = Date.now) {
  const rooms = new Map();
  function remove(id) {
    clearTimeout(rooms.get(id)?.timer);
    rooms.delete(id);
  }
  return function exchange(state, tradeId, message) {
    // 每次都从宿主会话和订单重算角色与条款，不接受客户端自报的买卖身份。
    let order;
    const trade = state.trades.find(t => t.id === tradeId);
    try { order = trade?.network === 'xctest2' ? automaticOrder(state,trade) : orderOf(state,tradeId); } catch {}
    if (!order || order.waiting || order.trade.delivered) {
      throw new Error('仅允许待交付的本地文件交易双方连接');
    }
    const buyer = order.role === 'buyer';
    const { type, id, peer, sdp, publicKey } = message ?? {};
    const fields = buyer ? { offer: 4, poll: 2 } : { listen: 3, poll: 2, answer: 4 };
    if (typeof type !== 'string' || !Object.hasOwn(fields, type) || fields[type] !== Object.keys(message).length) invalid();
    const binding = createHash('sha256').update(order.context).digest('hex');
    let room = rooms.get(tradeId);
    if (room && (room.until <= now() || room.binding !== binding)) {
      remove(tradeId);
      room = null;
    }
    if (type === 'offer' || type === 'listen') {
      if (message.binding !== binding || typeof publicKey !== 'string' || !/^04[0-9a-f]{128}$/.test(publicKey)) invalid();
      const entry = { id: randomUUID(), publicKey, sdp: buyer ? description(sdp) : null };
      if (!room && rooms.size >= 128) throw new Error('连接过多，请稍后重试');
      room ??= { binding };
      clearTimeout(room.timer);
      room.until = now() + ttl;
      room.timer = setTimeout(remove, ttl, tradeId).unref();
      if (buyer) room.buyer = entry;
      else room.seller = entry;
      rooms.set(tradeId, room);
      return { id: entry.id };
    }
    if (!id || id !== (buyer ? room?.buyer : room?.seller)?.id) invalid();
    const { buyer: b, seller: s } = room;
    if (type === 'answer') {
      if (!b || b.id !== peer || b.seen !== id || s.sdp) invalid();
      s.sdp = description(sdp);
      s.peer = peer;
      return {};
    }
    // 新会话必须等买家确认当前卖家的会话号，避免卖家接到已取消的旧 offer。
    if (!buyer) return b?.seen === id ? { sdp: b.sdp, peer: b.id, peerKey: b.publicKey } : {};
    b.seen = s?.id;
    if (s?.peer !== id) return {};
    remove(tradeId);
    return { sdp: s.sdp, peerKey: s.publicKey };
  };
}
