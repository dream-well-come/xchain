import { digest } from './vault.js';

export let relayOnly = false;
export function configureRelay(required) {
  if (typeof required !== 'boolean') throw Error('中继设置无效');
  relayOnly = required;
}

// 宿主按订单配对并交换连接公钥和 SDP，连接后业务数据只走 DataChannel。
export async function connectPeer({ role, signal, exchange, publicKey, context, iceServers = [], onStage }) {
  signal?.throwIfAborted();
  if (!['buyer', 'seller'].includes(role)) throw new Error('未知传输角色');
  if (!context || !publicKey) throw new Error('缺少订单或连接公钥');
  if (!globalThis.RTCPeerConnection) throw new Error('当前浏览器不支持 WebRTC');
  const pc = new RTCPeerConnection({ iceServers, ...(relayOnly ? {iceTransportPolicy:'relay'} : {}) });
  const { promise, resolve, reject } = Promise.withResolvers();
  let closed = false, peerKey;
  const timer = setTimeout(() => fail(new Error(peerKey ? '连接超时，请检查双方网络或中继' :
    '连接超时，尚未收到对方的连接信息')), 120_000);
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    pc.close();
  }
  function fail(error) {
    close();
    reject(error);
  }
  const abort = () => fail(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') fail(new Error('连接失败，请检查网络或配置 TURN 中继'));
  };

  function accept(channel) {
    if (channel.label !== 'ds-file-v1' || !channel.ordered || channel.maxRetransmits != null
      || channel.maxPacketLifeTime != null) return fail(new Error('传输通道不匹配'));
    channel.binaryType = 'arraybuffer';
    const ready = () => {
      clearTimeout(timer);
      resolve({ channel, close, peerKey });
    };
    channel.addEventListener('close', () => fail(new Error('传输连接已断开')), { once: true });
    if (channel.readyState === 'open') ready();
    else channel.addEventListener('open', ready, { once: true });
  }

  async function describe() {
    await pc.setLocalDescription();
    if (pc.iceGatheringState !== 'complete') await new Promise(done => {
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') done();
      };
    });
    if (closed) throw new Error('已取消连接');
    return pc.localDescription.sdp;
  }

  async function negotiate() {
    const buyer = role === 'buyer';
    if (buyer) accept(pc.createDataChannel('ds-file-v1'));
    else pc.ondatachannel = e => accept(e.channel);
    const binding = await digest(context);
    if (closed) return;
    const { id } = await exchange(buyer ? { type: 'offer', sdp: await describe(), publicKey, binding }
      : { type: 'listen', publicKey, binding });
    if (!closed) onStage?.(buyer ? '等待卖家应答' : '等待买家发起连接');
    while (!closed) {
      const { sdp, peer, peerKey: key } = await exchange({ type: 'poll', id });
      if (closed) return;
      if (sdp) {
        if (!key || key === publicKey) throw new Error('对端公钥无效，请重新连接');
        peerKey = key;
        onStage?.(relayOnly ? '正在建立加密中继连接' : '正在建立加密直连');
        await pc.setRemoteDescription({ type: buyer ? 'answer' : 'offer', sdp });
        if (!buyer) await exchange({ type: 'answer', id, peer, sdp: await describe() });
        return;
      }
      await new Promise(done => setTimeout(done, 700));
    }
  }

  // 不等待应答 POST 返回才开放通道。调用者 await 后可在下一个 message 事件前安装监听器。
  negotiate().catch(fail);
  return promise;
}
