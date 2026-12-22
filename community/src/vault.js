import { deliveryURL } from './source.js';
import { SHA256 } from './sha256.js';
import { fingerprintOf, hashBlob, MAX_FILE_BYTES } from './fingerprint.js';

// 文件密文与不可导出的本机包裹密钥留在当前浏览器。只允许下载用户确认的通用数据格式。
const utf8 = new TextEncoder();
const aes = { name: 'AES-GCM', length: 256 };
const suffix = /^(csv|tsv|txt|json|jsonl|ndjson|md|log|png|jpg|jpeg|webp|mp3|mp4|pdf|zip|parquet|xlsx)$/;
export const random = n => crypto.getRandomValues(new Uint8Array(n));
export const hex = data => Array.from(new Uint8Array(data), b => b.toString(16).padStart(2, '0')).join('');
export const digest = async (data, signal) => data instanceof Blob ? hashBlob(data, signal)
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

export async function sealFile(key, fp, file, signal) {
  if (!file.size || file.size > MAX_FILE_BYTES) throw new Error('请选择非空且不超过 2 GiB 的文件');
  signal?.throwIfAborted();
  if (file.size <= legacy) {
    const packet = await seal(key, fp, await file.arrayBuffer());
    return { ...packet, digest: await digest(packet.cipher) };
  }
  const iv = hex(random(12)), hash = new SHA256(), parts = [];
  for (let pos = 0; pos < file.size; pos += segment) {
    signal?.throwIfAborted();
    const raw = await file.slice(pos, pos + segment).arrayBuffer();
    const cipher = await crypto.subtle.encrypt(partParams(iv, fp, file.size, pos / segment), key, raw);
    hash.update(cipher);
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

const packetPrefix = 'rc2-seller:', preparedPrefix = 'rc2-prepared:';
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

export async function cacheSellerPacket(context, packet, secret) {
  const id = sellerPacketId(context);
  const saved = await protect(id, packet, secret);
  const sent = await checkAndWrite(preparedId(context), (s, exists) => {
    if (!exists) s.add(saved, id);
  });
  if (sent) throw new Error('本单已发送，请刷新核对');
}

// 仅索引两类卖家订单键，不读取文件内容，也不逐笔重删本机没有的历史订单。
export function syncSellerCache(closed) {
  return store(s => {
    function prune(prefix) {
      const keys = s.getAllKeys(IDBKeyRange.bound(prefix, prefix + '\uffff'));
      keys.onsuccess = () => {
        for (const key of keys.result) if (closed.has(key.slice(prefix.length))) s.delete(key);
      };
      return keys;
    }
    if (closed.size) prune(packetPrefix);
    return prune(preparedPrefix);
  });
}

async function protect(id, packet, secret) {
  const device = await crypto.subtle.generateKey(aes, false, ['encrypt', 'decrypt']);
  const sealed = await seal(device, id, utf8.encode(JSON.stringify(secret)));
  return { ...packet, device, sealed };
}

export async function cacheFile(id, packet, secret, exclusive = false) {
  const saved = await protect(id, packet, secret);
  if (exclusive) return addLocal(id, saved);
  await store(s => s.put(saved, id));
}

export async function readSecret(id, stored) {
  return JSON.parse(new TextDecoder().decode(await unseal(stored.device, id, stored.sealed)));
}

async function check(file, fingerprint, signal) {
  if (fingerprint.startsWith('link-v1:')) {
    if (file.size > 8192) throw new Error('链接过长');
    deliveryURL(await file.text());
  }
  if (await fingerprintOf(file, fingerprint.split(':')[0], signal) !== fingerprint) throw new Error('文件与挂单指纹不符');
}

export async function saveLocalFile(file, fingerprint, did, id = sellerId(did, fingerprint), signal) {
  await check(file, fingerprint, signal);
  const key = random(32);
  const aesKey = await crypto.subtle.importKey('raw', key, aes, false, ['encrypt']);
  const packet = await sealFile(aesKey, fingerprint, file, signal);
  const ext = file.name.split('.').at(-1).toLowerCase();
  await cacheFile(id, packet, { key: hex(key), ext: suffix.test(ext) ? ext : 'bin' });
}

export async function checkedFile(packet, secret, fingerprint, signal) {
  if (!/^[a-f0-9]{64}$/.test(secret.key)) throw new Error('数据密钥无效');
  const size = plainSize(byteSize(packet.cipher));
  if (!size || (fingerprint.startsWith('link-v1:') && size > 8192)) throw new Error('无效的文件长度');
  signal?.throwIfAborted();
  const key = await crypto.subtle.importKey('raw', binary(secret.key), aes, false, ['decrypt']);
  const ext = fingerprint.startsWith('dataset-v1:') ? 'zip' : suffix.test(secret.ext) ? secret.ext : 'bin';
  const parts = [];
  if (size <= legacy) parts.push(await unseal(key, fingerprint, packet));
  else {
    for (let i = 0; i * segment < size; i++) {
      signal?.throwIfAborted();
      const from = i * (segment + tag);
      const data = await packet.cipher.slice(from, from + segment + tag).arrayBuffer();
      const params = partParams(packet.iv, fingerprint, size, i);
      const raw = await crypto.subtle.decrypt(params, key, data).catch(() => { throw new Error('分块解密认证失败'); });
      parts.push(new Blob([raw]));
    }
  }
  const file = new File(parts, 'data.' + ext, { type: 'application/octet-stream' });
  await check(file, fingerprint, signal);
  return file;
}
