// 仅在买家的浏览器处理。明文头只含版本、随机盐和加密目录长度。
// 目录和各块分别认证，附加数据绑定网络、买卖双方、订单条款及块序号。
import { fileFingerprint, peerOf } from './trade.js';
import { MAX_FILE_BYTES } from './fingerprint.js';
import { orderContext, commitments } from './rc2-package.js';
import { transferBlock, purchaseSnapshot, restorePurchase, protectedReceiver, receiverId, buyerId,
  readSecret, random, checkedFile, byteSize, digest, plainSize, legacy } from './vault.js';

const utf8 = new TextEncoder(), magic = utf8.encode('WBK1');
const header = 24, maxIndex = 64 * 1024, block = 4 * 1024 ** 2, tag = 16;
const maximum = MAX_FILE_BYTES + Math.ceil(MAX_FILE_BYTES / block) * tag;
const invalid = () => { throw Error('备份内容不完整或与本单不符'); };
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const encode = value => utf8.encode(JSON.stringify(value));

export function purchase(state, id) {
  const t = state.trades.find(t => t.id === id);
  const fp = t?.delivery === 'result' ? t.resultFingerprint : t?.fingerprint;
  if (state.chain?.guest || t?.network !== 'xctest2' || state.did !== t.buyer ||
      !peerOf(t, state.did) || !fileFingerprint(fp) || !['key','link','result'].includes(t.delivery)) {
    throw Error('请使用原买家身份，核对订单和交付指纹');
  }
  const context = orderContext(t, t);
  const scope = [t.network, state.chain?.team ? 'team' : state.chain?.isolated ? 'isolated' : 'other', t.delivery, context];
  return { t, fp, context, scope: JSON.stringify(scope) };
}

async function archiveKey(password, salt, scope) {
  if (typeof password !== 'string' || password.trim().length < 12 || password.length > 256)
    throw Error('请使用 12 至 256 位独立备份密码');
  const base = await crypto.subtle.importKey('raw', utf8.encode(password), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name:'PBKDF2', salt, hash:'SHA-256', iterations:600000 },
    base, { name:'AES-GCM', length:256 }, false, ['encrypt','decrypt']);
  const additionalData = encode(['web3ai-purchase-v1', scope]);
  return async (op, index, bytes) => {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setUint32(8, index);
    try { return await crypto.subtle[op]({ name:'AES-GCM', iv, additionalData }, key, bytes); }
    catch { throw Error('备份密码、订单或网络不匹配，或备份已损坏'); }
  };
}

async function checkPacket({ context, fp }, packet, details, receiver, signal) {
  if (!hash(packet.digest) || !/^[0-9a-f]{24}$/.test(packet.iv) || !plainSize(byteSize(packet.cipher)) ||
      !details || details.secret || await digest(packet.cipher, signal) !== packet.digest) invalid();
  if (details.factor != null) {
    if (!Number.isInteger(details.draw) || details.draw < 0 || details.draw >= 2 ** 32 ||
        (receiver && (receiver.publicKey !== details.receiver || receiver.draw !== details.draw))) invalid();
    await commitments(context, packet, details);
  } else if (!details.key) invalid();
  // 新版保留钥匙包。旧版开包后只保留最终密钥，仍可直接核对原件。
  if (details.key) await checkedFile(packet, details, fp, signal);
}

export async function backupPurchase(order, password, signal, progress) {
  const { t, context, scope } = order;
  const { packet, receiver, chunks } = await purchaseSnapshot(context);
  signal?.throwIfAborted();
  const receipt = { orderId:t.id, observedAt:Date.now(), status:t.status, delivered:!!t.delivered,
    termsHash:t.termsHash, lockTxId:t.lockTxId, txId:t.txId };
  const index = { receipt };
  if (receiver?.sealed) index.receiver = await readSecret(receiverId(context), receiver);
  let data;
  if (packet) {
    const details = await readSecret(buyerId(context), packet);
    await checkPacket(order, packet, details, index.receiver, signal);
    index.packet = { iv:packet.iv, digest:packet.digest, details };
    data = new Blob([packet.cipher]);
  } else {
    if (!receiver) throw Error('本机尚无收件资料，请在原接收设备上操作。');
    if (!index.receiver) throw Error('旧版断点的接收密钥不可导出。请在原设备完成接收后备份。');
    index.hash = chunks[0]?.hash;
    data = new Blob(chunks.map(({ hash:h, offset, data }, i) => {
      const n = byteSize(data);
      if (!hash(h) || h !== index.hash || offset !== i * transferBlock ||
          n < 1 || n > transferBlock || (i < chunks.length - 1 && n !== transferBlock)) invalid();
      return data;
    }));
  }
  index.size = data.size;
  if (index.size > maximum) invalid();
  const salt = random(16), crypt = await archiveKey(password, salt, scope);
  const manifest = await crypt('encrypt', 0, encode(index));
  if (manifest.byteLength > maxIndex) invalid();
  const prefix = new Uint8Array(header);
  prefix.set(magic);
  prefix.set(salt, 4);
  new DataView(prefix.buffer).setUint32(20, manifest.byteLength);
  const parts = [prefix, manifest];
  for (let pos = 0; pos < data.size; pos += block) {
    signal?.throwIfAborted();
    const raw = await data.slice(pos, pos + block).arrayBuffer();
    parts.push(new Blob([await crypt('encrypt', 1 + pos/block, raw)]));
    progress?.(pos + raw.byteLength, data.size);
  }
  signal?.throwIfAborted();
  return { file:new Blob(parts, { type:'application/octet-stream' }), complete:!!packet, bytes:index.size };
}

export async function recoverPurchase(order, file, password, signal, progress, recheck) {
  const { t, context, scope } = order;
  if (!(file instanceof Blob) || file.size < header + tag || file.size > header + maxIndex + maximum + Math.ceil(maximum/block)*tag) invalid();
  const prefix = new Uint8Array(await file.slice(0, header).arrayBuffer());
  const n = new DataView(prefix.buffer).getUint32(20);
  if (!magic.every((b, i) => prefix[i] === b) || n <= tag || n > maxIndex || file.size < header + n) invalid();
  const crypt = await archiveKey(password, prefix.slice(4,20), scope);
  const raw = await crypt('decrypt', 0, await file.slice(header, header + n).arrayBuffer());
  const { size, receipt, receiver, packet, hash:h } = JSON.parse(new TextDecoder().decode(raw));
  if (!Number.isSafeInteger(size) || size < 0 || size > maximum ||
      file.size !== header + n + size + Math.ceil(size/block)*tag || receipt?.orderId !== t.id ||
      (receipt.termsHash && receipt.termsHash !== t.termsHash) || (!packet && (!receiver || (size && !hash(h))))) invalid();
  const unsignedPeer = !packet && !receipt.termsHash && t.status === 'ordered' &&
    !t.termsHash && !t.cloudStatus && !t.fundingPending;
  const restored = { chunks:[], receipt, unsignedPeer };
  if (receiver) restored.receiver = await protectedReceiver(context, receiver);
  const parts = [];
  for (let pos = 0; pos < size; pos += block) {
    signal?.throwIfAborted();
    const start = header + n + pos + pos/block*tag;
    const cipher = await file.slice(start, start + block + tag).arrayBuffer();
    const bytes = await crypt('decrypt', 1 + pos/block, cipher);
    parts.push(new Blob([bytes]));
    progress?.(pos + bytes.byteLength, size);
  }
  const data = new Blob(parts);
  if (packet) {
    const cipher = plainSize(size) > legacy ? data : await data.arrayBuffer();
    restored.packet = { iv:packet.iv, digest:packet.digest, cipher };
    restored.details = packet.details;
    await checkPacket(order, restored.packet, restored.details, receiver, signal);
  } else {
    for (let offset = 0; offset < size; offset += transferBlock) {
      restored.chunks.push({ hash:h, offset, data:data.slice(offset, offset + transferBlock) });
    }
  }
  await recheck?.();
  await restorePurchase(context, restored, signal);
  return { complete:!!packet, bytes:size };
}
