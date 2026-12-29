import { deliveryURL, isRemoteFile } from './source.js';
import { safeExtension, safeFileName, sourceExtension, verifiedDownload } from './file-format.js';
import { SHA256 } from './sha256.js';
import { measure } from './file-progress.js';
import { chunkFingerprint, fingerprintOf, hashBlob, MAX_FILE_BYTES } from './fingerprint.js';

// 文件密文与不可导出的本机包裹密钥留在当前浏览器。
const utf8 = new TextEncoder();
const aes = { name: 'AES-GCM', length: 256 };
export const random = n => crypto.getRandomValues(new Uint8Array(n));
export const hex = data => Array.from(new Uint8Array(data), b => b.toString(16).padStart(2, '0')).join('');
export const digest = async (data, signal, meter) => data instanceof Blob ? hashBlob(data, signal, meter)
  : hex(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? utf8.encode(data) : data));
export const binary = value => {
  if (typeof value !== 'string' || !/^(?:[a-f0-9]{2})+$/.test(value)) throw new Error('无效的加密数据');
  return Uint8Array.from(value.match(/../g), h => parseInt(h, 16));
};

export async function seal(key, context, bytes) {
  const iv = random(12);
  const cipher = await crypto.subtle.encrypt({ ...aes, iv, additionalData: utf8.encode(context) }, key, bytes);
  return { iv: hex(iv), cipher };
}

export async function unseal(key, context, { iv, cipher }) {
  try {
    return await crypto.subtle.decrypt({ ...aes, iv: binary(iv), additionalData: utf8.encode(context) }, key, cipher);
  } catch { throw new Error('解密认证失败，密钥、订单或密文不匹配'); }
}

// 旧包将整个文件作为一条 AES-GCM 消息。更大文件按 4 MiB 独立认证，末块按实际长度。
export const legacy = 32 * 1024 ** 2;
const segment = 4 * 1024 ** 2, tag = 16;
export const byteSize = data => data.size ?? data.byteLength;
export function plainSize(size) {
  if (!Number.isSafeInteger(size) || size <= tag) return 0;
  if (size <= legacy + tag) return size - tag;
  const count = Math.ceil(size / (segment + tag));
  const plain = size - count * tag;
  return plain > legacy && plain <= MAX_FILE_BYTES && count === Math.ceil(plain / segment) ? plain : 0;
}

// 每包使用新密钥。每块的 IV 由同一随机基值与块号异或得到，附加认证数据绑定指纹、原长和序号。
function partParams(iv, fp, size, index) {
  const nonce = binary(iv);
  const view = new DataView(nonce.buffer);
  view.setUint32(8, view.getUint32(8) ^ index);
  return { name: 'AES-GCM', iv: nonce, additionalData: utf8.encode(JSON.stringify(['ds-chunk-v1', fp, size, index])) };
}

// 只在本模块创建的本机密文来源上允许按块解密。校验失败或取消时，不提交任何新副本。
const readChunk = Symbol('readChunk');
async function* checkedChunks(file, fp, signal, meter, phase) {
  const check = chunkFingerprint(fp.split(':')[0]);
  meter?.update(phase, 0, file.size);
  for (let pos = 0; pos < file.size; pos += segment) {
    signal?.throwIfAborted();
    const raw = file[readChunk] ? await file[readChunk](pos / segment)
      : await measure(meter, 'io', () => file.slice(pos, pos + segment).arrayBuffer());
    if (raw.byteLength !== Math.min(segment, file.size - pos)) throw new Error('文件长度已变化');
    signal?.throwIfAborted();
    await measure(meter, 'crypto', () => check.append(new Uint8Array(raw)));
    yield { pos, raw };
    signal?.throwIfAborted();
    meter?.update(phase, pos + raw.byteLength, file.size);
  }
  if (await check.snapshot() !== fp) throw new Error('文件与挂单指纹不符');
}

export async function sealFile(key, fp, file, signal, meter, phase = '正在准备本单密文') {
  return encryptFile(key, fp, file, hex(random(12)), signal, meter, phase);
}

// 显式 IV 只用于本模块重建已经核验过的同一份密文，不允许外部导入。
async function encryptFile(key, fp, file, iv, signal, meter, phase) {
  if (!file.size || file.size > MAX_FILE_BYTES) throw new Error('请选择非空且不超过 2 GiB 的文件');
  signal?.throwIfAborted();
  if (file.size <= legacy) {
    meter?.update(phase);
    const bytes = await measure(meter, 'io', () => file.arrayBuffer());
    return measure(meter, 'crypto', async () => {
      const cipher = await crypto.subtle.encrypt({ ...aes, iv: binary(iv), additionalData: utf8.encode(fp) }, key, bytes);
      return { iv, cipher, digest: await digest(cipher) };
    });
  }
  const hash = new SHA256(), parts = [];
  for await (const { pos, raw } of checkedChunks(file, fp, signal, meter, phase)) {
    const cipher = await measure(meter, 'crypto', async () => {
      const bytes = await crypto.subtle.encrypt(partParams(iv, fp, file.size, pos / segment), key, raw);
      hash.update(bytes);
      return bytes;
    });
    parts.push(new Blob([cipher]));
  }
  signal?.throwIfAborted();
  return { iv, cipher: new Blob(parts), digest: hash.hex() };
}

let database;
async function store(operation) {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('ds-local-v1', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('files');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('请允许此网站使用本机存储'));
  });
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('files', 'readwrite');
    const req = operation(tx.objectStore('files'));
    tx.oncomplete = () => resolve(req.result);
    tx.onabort = () => reject(new Error('本机存储失败，请检查磁盘空间和浏览器权限'));
  });
}

// 断点只保存密文，按订单和连续分块序号隔离。密文变更时从头开始。
const range = id => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
export const transferBlock = 512 * 1024;
export const partials = {
  list: id => store(s => s.getAll(range(id))),
  put: (id, index, block) => store(s => s.put(block, [id, index])),
  clear: id => store(s => s.delete(range(id))),
};

export const readLocal = id => store(s => s.get(id));
export const removeLocal = id => store(s => s.delete(id));
export const addLocal = (id, value) => store(s => s.add(value, id));
export const hasLocal = id => store(s => s.count(id));
export const sellerId = (did, fingerprint) => JSON.stringify(['seller', did, fingerprint]);
export const buyerId = context => 'buyer:' + context;

const packetPrefix = 'rc2-seller:', preparedPrefix = 'rc2-prepared:', resendPrefix = 'rc2-resend:';
export const sellerPacketId = context => packetPrefix + context;
export const preparedId = context => preparedPrefix + context;

// 判断和写入使用同一事务，避免多个标签页把已清理的副本或回执重新写回。
function checkAndWrite(id, write) {
  return store(s => {
    const exists = s.count(id);
    exists.onsuccess = () => write(s, exists.result);
    return exists;
  });
}

export function markPrepared(context) {
  const id = sellerPacketId(context);
  return checkAndWrite(id, (s, exists) => {
    if (!exists) return;
    s.delete(id);
    s.put(true, preparedId(context));
  });
}

export async function cacheSellerPacket(context, packet, secret, key, fingerprint) {
  const id = sellerPacketId(context), resend = resendPrefix + context;
  const saved = await protect(id, packet, secret);
  // 原单 AES 密钥只保留不可导出的加密权限。补发记录不保存原文、专属包、随机因子或领取秘密。
  const receipt = await protect(resend, { key }, { iv: packet.iv, digest: packet.digest, fingerprint });
  const sent = await checkAndWrite(preparedId(context), (s, exists) => {
    if (exists) return;
    s.add(saved, id);
    s.add(receipt, resend);
  });
  if (sent) throw new Error('本单已发送，请刷新核对');
}

// 清理传输缓存。已成交单保留重建凭据，取消、到期释放和退款时一并移除。
export function syncSellerCache(closed, cancelled) {
  return store(s => {
    function prune(prefix, drop = closed) {
      const keys = s.getAllKeys(IDBKeyRange.bound(prefix, prefix + '\uffff'));
      keys.onsuccess = () => {
        for (const key of keys.result) if (drop.has(key.slice(prefix.length))) s.delete(key);
      };
      return keys;
    }
    if (closed.size) prune(packetPrefix);
    if (cancelled?.size) prune(resendPrefix, cancelled);
    return prune(preparedPrefix);
  });
}

async function protect(id, packet, secret) {
  const device = await crypto.subtle.generateKey(aes, false, ['encrypt', 'decrypt']);
  const sealed = await seal(device, id, utf8.encode(JSON.stringify(secret)));
  return { ...packet, device, sealed };
}


// 接收钥匙只在新建或从加密备份恢复时短暂导入，日常传输使用不可导出的 CryptoKey。
const receiverCurve = { name: 'ECDH', namedCurve: 'P-256' };
export const receiverId = context => 'rc2-receiver:' + context;
export const receiptId = context => 'rc2-receipt:' + context;
export async function protectedReceiver(context, source) {
  if (!source) {
    const keys = await crypto.subtle.generateKey(receiverCurve, true, ['deriveBits']);
    source = { jwk: await crypto.subtle.exportKey('jwk', keys.privateKey),
      publicKey: hex(await crypto.subtle.exportKey('raw', keys.publicKey)),
      draw: crypto.getRandomValues(new Uint32Array(1))[0] };
  }
  const { jwk, publicKey, draw } = source;
  if (!Number.isInteger(draw) || draw < 0 || draw >= 2 ** 32 || !/^04[a-f0-9]{128}$/.test(publicKey) ||
      !jwk?.d || jwk.kty !== 'EC' || jwk.crv !== 'P-256') throw Error('本单接收钥匙无效');
  const privateKey = await crypto.subtle.importKey('jwk', jwk, receiverCurve, false, ['deriveBits']);
  const pub = await crypto.subtle.importKey('raw', binary(publicKey), receiverCurve, false, []);
  const probe = await crypto.subtle.generateKey(receiverCurve, false, ['deriveBits']);
  const check = async (key, peer) => hex(await crypto.subtle.deriveBits({ ...receiverCurve, public: peer }, key, 256));
  if (await check(privateKey, probe.publicKey) !== await check(probe.privateKey, pub)) throw Error('本单收件密钥不匹配');
  return protect(receiverId(context), { privateKey, publicKey, draw }, { jwk, publicKey, draw });
}

// 只读同一时刻的快照，避免拼接断点和刚完成的完整包。
export function purchaseSnapshot(context) {
  const id = buyerId(context);
  return store(s => {
    const receiver = s.get(receiverId(context)), packet = s.get(id), chunks = s.getAll(range(id));
    return { get result() { return { receiver: receiver.result, packet: packet.result, chunks: chunks.result }; } };
  });
}

// 所有校验和密钥重封均在事务前完成。事务中再次检查当前副本及断点，任何冲突均不覆盖。
export async function restorePurchase(context, { receiver, packet, details, chunks, receipt, unsignedPeer }, signal) {
  const id = buyerId(context), key = receiverId(context);
  const saved = packet && await protect(id, packet, details);
  const record = await protect(receiptId(context), {}, receipt);
  signal?.throwIfAborted();
  const conflict = await store(s => {
    const old = s.get(key), complete = s.count(id), count = s.count(range(id));
    let conflict;
    count.onsuccess = () => {
      if (signal?.aborted) return;
      if (complete.result || count.result) { conflict = '本机已有副本或断点，未覆盖。请使用空白浏览器恢复。'; return; }
      if (old.result && (!receiver || old.result.publicKey !== receiver.publicKey || old.result.draw !== receiver.draw)) {
        // 换机时新页面可能已启动自动配对。仅有旧设备的实收断点，才能替换空的自动配对记录。
        if (!unsignedPeer || !receiver || !chunks.length || !old.result.autoCreated) {
          conflict = '本机已绑定另一把接收钥匙。请使用空白浏览器恢复。';
          return;
        }
        s.put(receiver, key);
      } else if (receiver && !old.result) s.add(receiver, key);
      if (saved) s.add(saved, id);
      for (const chunk of chunks) s.add(chunk, [id, chunk.offset / transferBlock]);
      s.put(record, receiptId(context));
    };
    return { get result() { return conflict; } };
  });
  signal?.throwIfAborted();
  if (conflict) throw Error(conflict);
}

export async function cacheFile(id, packet, secret, exclusive = false) {
  const saved = await protect(id, packet, secret);
  if (exclusive) return addLocal(id, saved);
  await store(s => s.put(saved, id));
}

export async function readSecret(id, stored) {
  return JSON.parse(new TextDecoder().decode(await unseal(stored.device, id, stored.sealed)));
}

async function check(file, fingerprint, signal, meter) {
  if (fingerprint.startsWith('link-v1:')) {
    if (file.size > 8192) throw new Error('链接过长');
    deliveryURL(await file.text());
  }
  if (await fingerprintOf(file, fingerprint.split(':')[0], signal, null, meter) !== fingerprint) throw new Error('文件与挂单指纹不符');
}

export async function saveLocalFile(file, fingerprint, did, id = sellerId(did, fingerprint), signal, meter) {
  const outgoing = Boolean(file[readChunk]) || id.startsWith('outgoing:');
  if (file.size <= legacy) await check(file, fingerprint, signal, meter);
  const key = random(32);
  const aesKey = await crypto.subtle.importKey('raw', key, aes, false, ['encrypt']);
  const packet = await sealFile(aesKey, fingerprint, file, signal, meter,
    outgoing ? '正在准备本单密文' : '正在核对原件并加密本机副本');
  signal?.throwIfAborted();
  const ext = sourceExtension(file.name);
  const fileName = outgoing ? file.fileName : !isRemoteFile(file) && /^(sha256|stream-v1):/.test(fingerprint)
    ? safeFileName(file.name) : undefined;
  meter?.update(outgoing ? '正在保存本单密文' : '正在保存本机加密副本');
  await measure(meter, 'io', () => cacheFile(id, packet, { key: hex(key), ext, fileName }));
}

// 不把原名写入 File.name、可枚举字段或公开挂单。名字可选，旧包不附加任何新字段。
function named(file, {fileName, ext}) {
  if (fileName !== undefined) {
    if (fileName !== safeFileName(fileName) || sourceExtension(fileName) !== ext) throw Error('文件名或后缀无效');
    Object.defineProperty(file, 'fileName', { value: fileName });
  }
  return file;
}

// 卖方逐单加密时直接读已认证的本机分块，不落地第二份完整明文。
// 大文件来源只供 sealFile 或 checkedFile 使用，二者均需完成指纹复核后才能返回。
export async function localSource(packet, secret, fingerprint, signal, meter) {
  if (!/^[a-f0-9]{64}$/.test(secret.key)) throw new Error('数据密钥无效');
  const size = plainSize(byteSize(packet.cipher));
  if (!size || (fingerprint.startsWith('link-v1:') && size > 8192)) throw new Error('无效的文件长度');
  signal?.throwIfAborted();
  const key = await crypto.subtle.importKey('raw', binary(secret.key), aes, false, ['decrypt']);
  const ext = fingerprint.startsWith('dataset-v1:') ? 'zip' : safeExtension(secret.ext);
  const name = 'data.' + ext;
  if (size <= legacy) {
    meter?.update('正在解密并核对指纹');
    const raw = await measure(meter, 'crypto', () => unseal(key, fingerprint, packet));
    const file = new File([raw], name, { type: 'application/octet-stream' });
    await check(file, fingerprint, signal, meter);
    return named(file, secret);
  }
  return named({
    size, name,
    async [readChunk](i) {
      signal?.throwIfAborted();
      const from = i * (segment + tag);
      const data = await measure(meter, 'io', () => packet.cipher.slice(from, from + segment + tag).arrayBuffer());
      const params = partParams(packet.iv, fingerprint, size, i);
      return measure(meter, 'crypto', () => crypto.subtle.decrypt(params, key, data)
        .catch(() => { throw new Error('分块解密认证失败'); }));
    },
  }, secret);
}

export async function checkedFile(packet, secret, fingerprint, signal, meter) {
  const source = await localSource(packet, secret, fingerprint, signal, meter);
  const finish = async file => {
    // 仅为未记录原名的历史 bin 恢复 Office。新单被标为宏或未知格式时保持受限。
    const checked = fingerprint.startsWith('dataset-v1:') || (secret.fileName && secret.ext === 'bin')
      ? file : await verifiedDownload(file, secret.ext, signal);
    return checked === source ? checked : named(checked, secret);
  };
  if (source.size <= legacy) return finish(source);
  const parts = [];
  for await (const { raw } of checkedChunks(source, fingerprint, signal, meter, '正在解密并核对原件指纹')) {
    parts.push(new Blob([raw]));
  }
  signal?.throwIfAborted();
  return finish(new File(parts, source.name, { type: 'application/octet-stream' }));
}

// 仅重放原单原件和认证数据。重建前完整核验不可变的本地快照，禁止用旧 IV 加密替换文件。
export async function reproduceCipher(context, source, fp, expected, signal) {
  const id = resendPrefix + context;
  const receipt = await readLocal(id);
  if (!receipt) throw Error('此浏览器没有原单补发凭据。请在原卖家设备操作，或使用已另存的密文。');
  const { iv, digest, fingerprint } = await readSecret(id, receipt);
  const key = receipt.key;
  if (fingerprint !== fp || digest !== expected || !/^[a-f0-9]{24}$/.test(iv) || key?.algorithm?.name !== 'AES-GCM' ||
      key.extractable || key.usages.length !== 1 || key.usages[0] !== 'encrypt') throw Error('补发凭据与本单不符');
  const original = await readLocal(source);
  if (!original) throw Error('此浏览器缺少本单原件，请在原卖家设备操作。');
  const file = await localSource(original, await readSecret(source, original), fp, signal);
  if (file.size > legacy) {
    // 小文件已在 localSource 中校验。大文件分块核验，第二次读取同一份只读密文 Blob。
    for await (const _ of checkedChunks(file, fp, signal)) { /* 仅复核 */ }
  }
  const packet = await encryptFile(key, fp, file, iv, signal);
  signal?.throwIfAborted();
  if (packet.digest !== expected) throw Error('重建密文与原签单不符，已停止导出');
  return packet.cipher;
}
