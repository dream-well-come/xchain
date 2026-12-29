const label = 'ds-chat-v1';
const validId = id => typeof id === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);
const validText = text => typeof text === 'string' && text.length <= 2000 && text.trim() !== '';

export async function declineChat({actor,peer,inviteId,post}) {
  await post({actor,peer,tab:crypto.randomUUID(),id:inviteId,type:'decline'},AbortSignal.timeout(12000));
}

// 邀请/应答只交换连接信息，独立的有序 DTLS 数据通道只接受文字和匹配的回执。
export function openChat({actor,peer,inviteId,post,onMessage,onClose,onState}) {
  const base = {actor,peer,tab:crypto.randomUUID()};
  const controller = new AbortController();
  const pending = new Map(), received = new Set();
  let id, pc, channel, opened = false, closed = false, timer, wake;
  let incoming = Promise.resolve(), queued = 0, sent = 0, seq = 0, start = 0, count = 0;
  const offline = () => finish('网络断开，私聊已结束');
  const close = () => finish('已退出私聊');
  globalThis.addEventListener?.('offline',offline);
  globalThis.addEventListener?.('pagehide',close);

  async function leave() {
    // 页面退出时不等待 HTTP 回包。意外掉线也会由两端心跳过期回收。
    if (id) {
      try { await post({...base,id,type:'close'},AbortSignal.timeout(5000)); } catch {}
    }
  }
  function finish(reason) {
    if (closed) return;
    closed = true;
    controller.abort();
    clearTimeout(timer);
    wake?.();
    globalThis.removeEventListener?.('offline',offline);
    globalThis.removeEventListener?.('pagehide',close);
    channel?.close();
    pc?.close();
    for (const job of pending.values()) {
      clearTimeout(job.timer);
      job.reject(Error('未收到对方回执，请与对方核对'));
    }
    pending.clear();
    leave();
    onClose(reason);
  }
  async function send(text) {
    if (closed || !opened || channel.readyState !== 'open') throw Error('请先接通私聊');
    if (!validText(text)) throw Error('请输入 1 至 2000 个字符');
    if (pending.size >= 8) throw Error('请等待对方接收前面的消息');
    const id = crypto.randomUUID();
    const job = Promise.withResolvers();
    pending.set(id,job);
    job.timer = setTimeout(() => finish('等待对方回执超时，私聊已断开'),15000);
    try { channel.send(JSON.stringify({type:'text',id,seq:++sent,text})); }
    catch { finish('消息未能发出，私聊已断开'); }
    return job.promise;
  }
  function receive({data}) {
    if (closed) return;
    try {
      if (!opened || typeof data !== 'string' || data.length > 12500) throw Error();
      const frame = JSON.parse(data);
      const {type,id,text} = frame;
      if (!validId(id)) throw Error();
      if (type === 'ack' && Object.keys(frame).length === 2) {
        const job = pending.get(id);
        if (!job) throw Error();
        clearTimeout(job.timer);
        pending.delete(id);
        job.resolve(id);
        return;
      }
      if (Date.now() >= start+60000) { start = Date.now(); count = 0; }
      if (type !== 'text' || Object.keys(frame).length !== 4 || !validText(text) ||
          frame.seq !== ++seq || received.has(id) || queued >= 8 || ++count > 120) throw Error();
      received.add(id);
      if (received.size > 256) received.delete(received.values().next().value);
      queued++;
      incoming = incoming.then(async () => {
        if (closed) return;
        await onMessage(text,id);
        queued--;
        if (!closed) channel.send(JSON.stringify({type:'ack',id}));
      }).catch(() => finish('未能保存或确认消息，私聊已断开'));
    } catch { finish('消息无效或过于频繁，私聊已断开'); }
  }
  function attach(ch) {
    if (closed || channel || ch.label !== label || !ch.ordered || ch.maxRetransmits != null ||
        ch.maxPacketLifeTime != null || ch.protocol) return finish('私聊通道不匹配');
    channel = ch;
    ch.onmessage = receive;
    ch.onclose = () => finish('对方已退出或连接已断开');
    ch.onerror = () => finish('私聊连接出错');
    const ready = () => {
      if (closed || opened) return;
      opened = true;
      clearTimeout(timer);
      onState('open');
    };
    ch.onopen = ready;
    if (ch.readyState === 'open') ready();
  }
  function signal(fields) {
    return post({...base,id,...fields},AbortSignal.any([controller.signal,AbortSignal.timeout(12000)]));
  }
  async function describe(type) {
    await pc.setLocalDescription();
    if (pc.iceGatheringState !== 'complete' && !closed) await new Promise(done => {
      wake = done;
      pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') done(); };
    });
    if (!closed) await signal({type,sdp:pc.localDescription.sdp});
  }
  async function connect() {
    if (closed) return;
    if (!globalThis.RTCPeerConnection) throw Error('当前浏览器不支持 WebRTC 私聊');
    onState(inviteId ? 'connecting' : 'waiting');
    timer = setTimeout(() => finish('私聊邀请超时'),75000);
    // 请求已离开本机时仍取回会话号，避免用户立即退出后留下悬空邀请。
    let reply = await post({...base,...(inviteId ? {id:inviteId,type:'accept'} : {type:'invite'})},
      AbortSignal.timeout(12000));
    id = reply.id;
    if (closed) return leave();
    let caller;
    while (!closed) {
      if (!pc && typeof reply.initiator === 'boolean') {
        caller = reply.initiator;
        clearTimeout(timer);
        timer = setTimeout(() => finish('私聊连接超时，请核对网络或中继配置'),90000);
        if (!inviteId) onState('connecting');
        pc = new RTCPeerConnection({iceServers:reply.iceServers,
          ...(reply.relayOnly ? {iceTransportPolicy:'relay'} : {})});
        pc.onconnectionstatechange = () => {
          if (['disconnected','failed','closed'].includes(pc.connectionState)) finish('私聊已断开');
        };
        pc.ontrack = () => finish('私聊不支持音视频');
        pc.ondatachannel = e => attach(e.channel);
        if (caller) {
          attach(pc.createDataChannel(label));
          await describe('offer');
        }
      }
      if (closed) return;
      if (reply.sdp) {
        await pc.setRemoteDescription({type:caller ? 'answer' : 'offer',sdp:reply.sdp});
        if (!closed && !caller) await describe('answer');
      }
      if (closed) return;
      await new Promise(done => {
        const pause = setTimeout(done,opened ? 5000 : pc ? 1000 : 2500);
        wake = () => { clearTimeout(pause); done(); };
      });
      if (!closed) reply = await signal({type:'poll'});
    }
  }
  queueMicrotask(() => connect().catch(error => finish(error.name === 'Error' && error.message ||
    '无法建立或维持私聊，请核对网络和登录状态')));
  return {send, close, get id() { return id; }};
}
