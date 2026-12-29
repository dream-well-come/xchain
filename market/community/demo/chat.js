import { randomUUID } from 'node:crypto';
import { TeamError } from '../rc2/team-auth.mjs';
import { description } from './signals.js';

const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const validDid = v => typeof v === 'string' && /^(?:[a-f0-9]{64}|did:demo:[\w.-]{1,64})$/.test(v);
function reject(message = '无效的私聊请求', code = 400) { throw new TeamError(message,code); }

export async function chatBody(req, origin) {
  if (req.method !== 'POST') reject('仅接受 POST',405);
  if (req.headers.origin !== origin) reject('请从当前社区发起私聊',403);
  if (req.headers['content-type'] !== 'application/json') reject('只接受 JSON',415);
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 32768) reject('请求过大',413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { reject(); }
}

// 只保留限时配对与连接描述。正文、回执、历史记录均不经社区 API。
export function createChat({ ice = () => [], relayOnly = false, now = Date.now } = {}) {
  const rooms = new Map(), rates = new Map();
  function remove(room) {
    clearTimeout(room.timer);
    rooms.delete(room.id);
  }
  function expire(room, until) {
    clearTimeout(room.timer);
    room.until = until;
    room.timer = setTimeout(remove, until - now(), room).unref();
  }
  function prune() {
    // 邀请只绑定发起人。接通后任一端登录失效即可重邀，无需对方再发 close。
    for (const room of rooms.values()) {
      if (room.until <= now() || room.from.session?.expired || room.to?.session?.expired) remove(room);
    }
    for (const [did,b] of rates) if (b.until <= now()) rates.delete(did);
  }
  function invites(did) {
    prune();
    return [...rooms.values()].filter(r => !r.to && r.recipient === did)
      .map(r => ({id:r.id, peer:r.from.did}));
  }

  async function exchange(actor, data, session, snapshot) {
    const {type, peer, tab, id, sdp} = data ?? {};
    if (!validDid(actor) || actor !== data?.actor) reject('请核对当前授权身份',403);
    const handshake = type === 'offer' || type === 'answer';
    if (!validDid(peer) || actor === peer || !uuid(tab) ||
        !['invite','accept','decline','offer','answer','poll','close'].includes(type) ||
        (type !== 'invite' && !uuid(id)) || (handshake && typeof sdp !== 'string') ||
        Object.keys(data).length !== (type === 'invite' ? 4 : handshake ? 6 : 5)) reject();
    prune();
    if (!rates.has(actor) && rates.size >= 512) reject('私聊繁忙，请稍后重试',429);
    const rate = rates.get(actor) ?? {until:now()+60_000, count:0, joins:0};
    rates.set(actor,rate);
    if (++rate.count > 180) reject('私聊操作过于频繁',429);
    const side = {did:actor,tab,session};
    if (type === 'invite' || type === 'accept') {
      if (++rate.joins > 8) reject('私聊邀请过于频繁，请稍后重试',429);
      const state = await snapshot();
      if (session?.expired) reject('登录已失效，请重新登录',401);
      const active = did => state.identities.some(i => i.did === did &&
        (i.status === 'active' || (!state.chain && i.status == null)));
      if (state.did !== actor || state.chain?.guest || (state.chain && state.chain.identityStatus !== 'active') ||
          !active(actor) || !active(peer)) reject('当前双方身份暂不可用',403);
      prune();
    }
    let room;
    if (type === 'invite') {
      const list = [...rooms.values()];
      room = list.find(r => r.from.did === peer && r.recipient === actor);
      if (!room) {
        if (list.some(r => r.from.did === actor && r.recipient === peer))
          reject('已与对方建立私聊或发出邀请，请检查其他窗口',409);
        if (rooms.size >= 128 || list.filter(r => !r.to && r.from.did === actor).length >= 3 ||
            list.filter(r => !r.to && r.recipient === peer).length >= 8) reject('私聊邀请较多，请稍后重试',429);
        room = {id:randomUUID(), from:side, recipient:peer};
        rooms.set(room.id,room);
        expire(room,now()+60_000);
        return {id:room.id};
      }
    } else room = rooms.get(id);
    // 双端的 DataChannel 关闭事件都会发出回收请求，后到的一端无需重复报错。
    if (!room && type === 'close') return {};
    if (!room) reject('私聊已结束、被拒绝或邀请已过期',410);
    const initiator = room.from.did === actor;
    if (initiator ? room.recipient !== peer : room.from.did !== peer || room.recipient !== actor)
      reject('私聊身份不匹配',403);
    // 同时互邀视作双方同意。其他标签页不能替换或终止已接通的会话。
    if (['invite','accept','decline'].includes(type)) {
      if (initiator || room.to) reject('邀请已处理',409);
      if (type === 'decline') { remove(room); return {}; }
      const active = did => [...rooms.values()].filter(r => r.to && (r.from.did === did || r.to.did === did)).length;
      if (active(actor) >= 8 || active(peer) >= 8) reject('一方已有 8 个进行中的私聊，请先退出空闲会话',429);
      room.to = side;
      expire(room,now()+90_000);
    }
    const me = initiator ? room.from : room.to;
    if (me?.tab !== tab || me.session !== session) reject('请从原会话继续私聊',403);
    if (type === 'close') { remove(room); return {}; }
    if (!room.to) {
      if (type !== 'poll') reject();
      return {id:room.id};
    }
    if (handshake) {
      if (initiator !== (type === 'offer') || me.sent || (!initiator && !me.received)) reject();
      me.sdp = description(sdp);
      me.sent = true;
      return {};
    }
    const other = initiator ? room.to : room.from;
    const result = {id:room.id,initiator};
    if (!me.started) {
      Object.assign(result,{iceServers:ice(),relayOnly});
      me.started = true;
    }
    if (other.sdp) {
      result.sdp = other.sdp;
      delete other.sdp;
      me.received = true;
    }
    // 两端都取到连接描述后，单方心跳不能无限续期。
    me.last = now();
    if (me.received && other.received) expire(room,Math.min(me.last,other.last)+90_000);
    return result;
  }
  function revoke(did) {
    for (const room of rooms.values()) if (room.from.did === did || room.recipient === did) remove(room);
  }
  return {exchange,invites,revoke};
}
