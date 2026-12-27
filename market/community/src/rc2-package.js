// 钥匙包只含买家才能读的随机因子。开包还需要从领取交易取得本单秘密。
import { isConfirmed, isRefunded } from './trade.js';
import { measure } from './file-progress.js';
import { localSource, random, hex, binary, sealFile, digest, checkedFile, cacheSellerPacket, readLocal, readSecret,
  sellerId, sellerPacketId, preparedId, hasLocal, syncSellerCache } from './vault.js';

const word = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
// 旧订单的签单承诺仍需原有字段，新订单不再随钥匙包披露原文。
const legacySampleSize = bytes => Math.min(256, Math.floor(bytes / 100));

export function orderContext(t, l) {
  const { id, buyer, seller, listingId, amount, lockFee, settleFee, commission, sellerNet } = t;
  if (t.fingerprint !== l.fingerprint || t.license !== l.license || t.mode !== l.mode ||
      ![lockFee, settleFee, commission, sellerNet].every(v => typeof v === 'string' && /^(0|[1-9]\d*)$/.test(v)) ||
      BigInt(commission) + BigInt(sellerNet) !== BigInt(amount)) throw new Error('本单条款或分账明细不完整，请刷新核对');
  return JSON.stringify(['ds-delivery-rc2', id, listingId, buyer, seller, amount, l.fingerprint,
    l.license, l.mode, lockFee, settleFee, commission, sellerNet,
    ...(l.delivery === 'result' ? ['result', t.inputFingerprint, t.resultFingerprint] : [])]);
}

async function fileKey(context, factor, secret) {
  const base = await crypto.subtle.importKey('raw', binary(factor), 'HKDF', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: binary(secret),
    info: new TextEncoder().encode(context) }, base, 256);
}

export async function encryptOrder({ context, listing }, file, receiver, draw, signal, meter) {
  if (!Number.isInteger(draw) || draw < 0 || draw >= 2 ** 32) throw new Error('无效的接收参数');
  const factor = hex(random(32)), secret = hex(random(32));
  const key = await crypto.subtle.importKey('raw', await fileKey(context, factor, secret), 'AES-GCM', false, ['encrypt']);
  const packet = await sealFile(key, listing.fingerprint, file, signal, meter);
  return { packet, details: { factor, secret, secretHash: await digest(binary(secret)),
    ext: file.name.split('.').at(-1), receiver, draw, sample: '' } };
}

// 只使用订单签订时的稳定条款。缺失、撤块、在途或凭证不全均不触发回收。
export function sellerCachePlan({ did, trades }) {
  const closed = new Set(), pending = new Map();
  for (const t of trades) {
    if (t.network !== 'xctest2' || t.seller !== did) continue;
    const cancelled = t.status === 'failed' && !t.txId && !t.lockTxId;
    let context;
    try { context = orderContext(t, t); } catch { continue; }
    if (cancelled || isRefunded(t) || isConfirmed(t)) closed.add(context);
    else if (t.status === 'ordered') pending.set(preparedId(context), t);
  }
  return { closed, pending };
}

export async function syncSellerOrders(state) {
  const { closed, pending } = sellerCachePlan(state);
  if (!closed.size && !pending.size) return;
  const keys = await syncSellerCache(closed);
  for (const key of keys) if (pending.has(key)) pending.get(key).prepared = true;
}

// 加密副本按稳定订单号隔离，重新连接沿用同单密文、买家公钥和原签单参数。
export async function sellerPacket(order, receiver, draw, signal, meter) {
  const id = sellerPacketId(order.context);
  meter?.update('正在核对本单缓存');
  const packet = await measure(meter, 'io', () => readLocal(id));
  if (packet) {
    const details = await readSecret(id, packet);
    if (receiver !== details.receiver || draw !== details.draw) {
      throw new Error('本单已绑定原接收设备，请使用原设备重连或取消后重新下单');
    }
    // 旧版曾在续传缓存中保留随机片段。未签单可沿用密文，签过的承诺仍由宿主复核。
    details.sample = '';
    return { packet, details };
  }
  if (await hasLocal(preparedId(order.context))) throw new Error('买家已收到本单资料，请刷新交易状态');
  const { fingerprint, seller } = order.listing;
  const source = order.sourceId ?? sellerId(seller, fingerprint);
  const local = await measure(meter, 'io', () => readLocal(source));
  if (!local) throw new Error('本机未找到加密文件，请重新选择原件');
  const file = await localSource(local, await readSecret(source, local), fingerprint, signal, meter);
  const sale = await encryptOrder(order, file, receiver, draw, signal, meter);
  signal?.throwIfAborted();
  meter?.update('正在保存本单密文');
  await measure(meter, 'io', () => cacheSellerPacket(order.context, sale.packet, sale.details));
  return sale;
}

// 买家先用自己的私钥解出因子，在本机重算四个承诺，宿主独立核对签单和秘密保管回执。
export async function commitments(context, packet, { factor, secretHash, ext, receiver, draw, sample }) {
  if (!word(factor) || !word(secretHash) || !/^04[0-9a-f]{128}$/.test(receiver) ||
      !/^[a-z0-9]{1,8}$/.test(ext) || typeof sample !== 'string' ||
      (sample && (packet.cipher instanceof Blob || !/^[a-f0-9]+$/.test(sample) || sample.length !== 2 * legacySampleSize(packet.cipher.byteLength - 16)))) {
    throw new Error('专属钥匙包内容无效，已停止锁款');
  }
  const factorHash = await digest(binary(factor));
  const packageHash = await digest(JSON.stringify([context, receiver, packet.iv, packet.digest,
    secretHash, factorHash, ext, draw, sample]));
  return { digest: packet.digest, factorHash, secretHash, packageHash };
}

export async function openOrder(order, packet, { factor, secretHash, ext }, secret, signal, meter) {
  if (!word(secret) || await digest(binary(secret)) !== secretHash) throw new Error('领取秘密与本单承诺不匹配');
  const saved = { key: hex(await fileKey(order.context, factor, secret)), ext };
  const file = await checkedFile(packet, saved, order.listing.fingerprint, signal, meter);
  return { file, saved };
}
