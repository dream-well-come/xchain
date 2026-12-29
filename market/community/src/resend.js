// 卖家主动补发原密文。买家仍需持有原单专属包及有效领取秘密，不能以此重新签单或结算。
import { fileFingerprint, isConfirmed, peerOf } from './trade.js';
import { resultId } from './delivery.js';
import { orderContext } from './rc2-package.js';
import { digest, readLocal, reproduceCipher, sellerId, sellerPacketId } from './vault.js';

const hash = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const fingerprint = t => t.delivery === 'result' ? t.resultFingerprint : t.fingerprint;

export function canResend(t, state) {
  return t?.network === 'xctest2' && !!state?.chain && !state.chain.guest && !t.accountNotice &&
    state.chain.identityStatus === 'active' && t.seller === state.did && !!peerOf(t, state.did) &&
    ['key', 'link', 'result'].includes(t.delivery) && fileFingerprint(t.fingerprint) &&
    t.fingerprint.startsWith('link-v1:') === (t.delivery === 'link') &&
    (t.delivery !== 'result' || (fileFingerprint(t.resultFingerprint) && t.resultFingerprint.startsWith('sha256:') &&
      t.resultFingerprint !== t.fingerprint && (!t.inputFingerprint || t.inputReceived === true))) &&
    hash(t.digest) && hash(t.termsHash) &&
    (['ordered', 'pending', 'locked', 'claimPending'].includes(t.status) || isConfirmed(t));
}

export async function resendCipher(state, id, signal) {
  signal?.throwIfAborted();
  const t = state.trades.find(t => t.id === id);
  if (!canResend(t, state)) throw Error('仅允许原卖家补发已签单且仍有效的订单密文');
  const context = orderContext(t, t);
  const source = t.delivery === 'result' ? resultId(t) : sellerId(state.did, t.fingerprint);
  // 交付回执前或旧版云盘订单的原密文仍在时直接取用。不需要读取专属包。
  const packet = await readLocal(sellerPacketId(context));
  let cipher;
  if (packet) {
    if (packet.digest !== t.digest || await digest(packet.cipher, signal) !== t.digest)
      throw Error('本机密文与原签单不符，已停止导出');
    cipher = packet.cipher;
  } else {
    cipher = await reproduceCipher(context, source, fingerprint(t), t.digest, signal);
  }
  signal?.throwIfAborted();
  return new Blob([cipher], { type: 'application/octet-stream' });
}

// 重建大文件可能跨越数个区块。导出前后均要核对当前会话与最初选中的交易。
export async function downloadResend(service, state, button, signal) {
  const id = button.dataset.id;
  const original = state.trades.find(t=>t.id===id);
  async function current() {
    signal.throwIfAborted();
    const snapshot = await service.read();
    signal.throwIfAborted();
    const t = snapshot.trades.find(t=>t.id===id);
    if (!button.isConnected || !canResend(original,state) || !canResend(t,snapshot) ||
        snapshot.chain.team !== state.chain.team || snapshot.chain.isolated !== state.chain.isolated ||
        t.delivery !== original.delivery ||
        t.digest !== original.digest || t.termsHash !== original.termsHash ||
        orderContext(t,t) !== orderContext(original,original)) throw Error('身份或订单已变化，请重新核对');
    return snapshot;
  }
  const file = await resendCipher(await current(),id,signal);
  await current();
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = 'cipher-' + id.slice(0,12) + '.bin';
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),60000);
  return '已请求下载本单密文，请核对买家身份后再交付。';
}
