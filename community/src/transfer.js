import { measure } from './file-progress.js';
import { inputContext, resultId } from './delivery.js';
import { disclosed, fileFingerprint, isTransferable, peerOf } from './trade.js';
import { SHA256 } from './sha256.js';
import { transferBlock, receiverId, protectedReceiver, localSource, byteSize, plainSize, legacy, random, hex, binary, seal, unseal, digest, readLocal, addLocal, cacheFile, removeLocal, saveLocalFile, sellerId, buyerId, readSecret, checkedFile, partials, markPrepared } from './vault.js';
import { orderContext, commitments, sellerPacket } from './rc2-package.js';

const utf8 = new TextEncoder();
const frame = 16 * 1024, block = transferBlock;
const curve = { name: 'ECDH', namedCurve: 'P-256' };
const invalid = () => { throw new Error('传输数据或顺序异常，请重新连接'); };

function fileOrder(state, t) {
  const l = t && state.listings.find(l => l.id === t.listingId);
  if (!isTransferable(t) || !peerOf(t, state.did) || l?.seller !== t.seller ||
      !['key','link','result'].includes(l.delivery) || (t.delivery ?? l.delivery) !== l.delivery ||
      !fileFingerprint(l.fingerprint) || l.fingerprint.startsWith('link-v1:') !== (l.delivery === 'link') ||
      t.amount !== l.price || (t.fingerprint && t.fingerprint !== l.fingerprint)) {
    throw new Error('订单不可用，请核对身份、成交状态和挂单');
  }
  const rc2 = t.network === 'xctest2';
  if (rc2 && t.seller === state.did && t.prepared && !t.fundingPending) throw new Error('本单已发送，请刷新核对');
  const role = t.buyer === state.did ? 'buyer' : 'seller';
  const result = l.delivery === 'result';
  const input = Boolean(result && t.inputFingerprint && !t.inputReceived);
  const waiting = result && !input && !t.resultFingerprint;
  const fingerprint = result ? (input ? t.inputFingerprint : t.resultFingerprint) : l.fingerprint;
  if (result && (t.fingerprint !== l.fingerprint || t.resultFingerprint === l.fingerprint ||
      (!waiting && !/^sha256:[a-f0-9]{64}$/.test(fingerprint)) ||
      (input && t.resultFingerprint) || ((input || waiting) && t.status !== 'ordered'))) {
    throw new Error('本单输入或结果指纹无效');
  }
  const context = input ? inputContext(t) : rc2 ? orderContext(t, l)
    : JSON.stringify(['ds-delivery-v1', t.id, t.txId, t.listingId, t.buyer, t.seller, t.amount, fingerprint]);
  const sourceId = input ? context : result ? resultId(t) : sellerId(t.seller, fingerprint);
  return { role, trade: t, listing: result ? { ...l, fingerprint } : l, context, rc2, sourceId, input, waiting };
}

export function orderOf(state, id) {
  return fileOrder(state, state.trades.find(t => t.id === id));
}

// 自动通道只处理待交付的测试链订单。演示通道收包会触发模拟锁款，不能后台运行。
export function automaticOrder(state, t) {
  if (state.chain?.guest || (state.chain?.identityStatus && state.chain.identityStatus !== 'active') ||
      t?.network !== 'xctest2' || t.status !== 'ordered' || t.fundingPending || t.prepared ||
      t.accountNotice || t.cloudStatus || disclosed(t)) return;
  try {
    const order = fileOrder(state, t);
    if (!order.waiting && order.listing.active !== false) return order;
  } catch { /* 无权访问或条款不完整，等待刷新 */ }
}

export function pendingSales(state) {
  const orders = [];
  for (const t of state.trades) {
    if (t.network !== 'xctest2' || t.seller !== state.did || t.status !== 'ordered' || t.delivered || t.prepared || t.fundingPending) continue;
    try {
      const order = fileOrder(state, t);
      if (order.listing.delivery !== 'result') orders.push(order);
    } catch { /* 单笔资料不全不影响其他订单 */ }
  }
  return orders;
}

export async function ephemeral() {
  const pair = await crypto.subtle.generateKey(curve, false, ['deriveBits']);
  return { privateKey: pair.privateKey, publicKey: hex(await crypto.subtle.exportKey('raw', pair.publicKey)) };
}

export async function transferKeys(order, automatic = false) {
  if (!order.rc2 || order.input || order.role !== 'buyer') return ephemeral();
  const id = receiverId(order.context);
  const saved = await readLocal(id);
  if (saved) return saved;
  const keys = await protectedReceiver(order.context);
  if (automatic) keys.autoCreated = true;
  await addLocal(id, keys);
  return keys;
}

async function keyDeriver(privateKey, peer, context) {
  if (typeof peer !== 'string' || !/^04[0-9a-f]{128}$/.test(peer)) invalid();
  const publicKey = await crypto.subtle.importKey('raw', binary(peer), curve, false, []);
  const bits = await crypto.subtle.deriveBits({ ...curve, public: publicKey }, privateKey, 256);
  const base = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  return (salt, algorithm, usages) => crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: utf8.encode(salt), info: utf8.encode(context) }, base, algorithm, false, usages);
}

// 只使用宿主为本单配对的公钥。双向证明持有对应私钥，认证和包裹使用独立的派生密钥。
async function sessionKeys(privateKey, peer, context) {
  const derive = await keyDeriver(privateKey, peer, context);
  const wrapping = await derive('ds-wrap-v1', { name: 'AES-GCM', length: 256 }, ['encrypt', 'decrypt']);
  const auth = await derive('ds-auth-v1', { name: 'HMAC', hash: 'SHA-256', length: 256 }, ['sign', 'verify']);
  const data = values => utf8.encode(JSON.stringify(values));
  return {
    wrapping,
    async sign(...values) { return hex(await crypto.subtle.sign('HMAC', auth, data(values))); },
    async check(mac, ...values) {
      if (typeof mac !== 'string' || !/^[a-f0-9]{64}$/.test(mac) ||
          !await crypto.subtle.verify('HMAC', auth, binary(mac), data(values))) invalid();
    },
  };
}

// 宿主以预设的领款签名公钥核实此独立加密公钥。每次投递生成新密钥，重试沿用订单秘密。
export async function custodyEnvelope(recipient, id, proof, secret) {
  const sender = await ephemeral();
  const context = JSON.stringify(['xctest2', recipient, sender.publicKey, id, proof.secretHash,
    proof.digest, proof.factorHash, proof.packageHash]);
  const derive = await keyDeriver(sender.privateKey, recipient, context);
  const key = await derive('ds-custody-v1', { name: 'AES-GCM', length: 256 }, ['encrypt']);
  const { iv, cipher } = await seal(key, context, binary(secret));
  return sender.publicKey + iv + hex(cipher);
}

export async function wrapKey(privateKey, peer, context) {
  return (await sessionKeys(privateKey, peer, context)).wrapping;
}

// 在线直传和云盘错时交付使用相同的签单、领款托管与本地验包流程。
export async function sealSale(order, sale, advance, cloud) {
  const proof = await commitments(order.context, sale.packet, sale.details);
  const { custodyKey } = await advance('custodyKey');
  const envelope = await custodyEnvelope(custodyKey, order.trade.id, proof, sale.details.secret);
  const { receiver, draw } = sale.details;
  await advance('seal', { ...proof, envelope, ...(cloud && { receiver, draw, cloud }) });
  return proof;
}

export async function savePurchase(context, packet, details, advance, signal, meter) {
  const fields = await commitments(context, packet, details);
  await advance('verify', fields);
  signal.throwIfAborted();
  const id = buyerId(context);
  meter?.update('正在保存本机密文和钥匙包');
  await measure(meter, 'io', () => cacheFile(id, packet, details, true));
  await partials.clear(id).catch(() => {});
  return fields;
}

// 一个窗口最多 32 帧。每个密文块写入浏览器后才允许发送下一块。
function pipe(channel, signal) {
  const queue = [];
  let pending, failure;
  function fail(error) {
    failure = error;
    pending?.reject(error);
  }
  const closed = () => fail(new Error('连接已中断。双方重新连接后可从已保存的密文块继续。'));
  channel.addEventListener('close', closed);
  channel.addEventListener('error', closed);
  signal.addEventListener('abort', () => fail(signal.reason), { once: true });
  channel.onmessage = ({ data }) => {
    if (queue.length >= 33 || (typeof data === 'string' ? data.length > 2048 : !(data?.byteLength <= frame))) {
      closed();
      channel.close();
    } else if (pending) {
      pending.resolve(data);
      pending = null;
    } else queue.push(data);
  };
  function send(data) {
    signal.throwIfAborted();
    if (failure) throw failure;
    channel.send(data instanceof ArrayBuffer ? data : JSON.stringify(data));
  }
  async function receive(type) {
    signal.throwIfAborted();
    if (failure) throw failure;
    let data = queue.shift();
    if (data === undefined) {
      pending = Promise.withResolvers();
      // 大文件打包、重读断点和验签可能耗时，网络帧和逐块确认仍使用原先的空闲超时。
      const processing = ['header','offset','verified','prepared','accepted'].includes(type);
      // 专属包要等对方在钱包中签单，等待窗口需覆盖 210 秒的签单请求。
      const timeout = setTimeout(closed, processing ? 900000 : type === 'package' ? 240000 : 120000);
      try { data = await pending.promise; } finally { clearTimeout(timeout); }
    }
    if (!type) {
      if (!(data instanceof ArrayBuffer)) invalid();
      return data;
    }
    if (typeof data !== 'string') invalid();
    const msg = JSON.parse(data);
    if (msg?.type !== type) invalid();
    return msg;
  }
  return { send, receive };
}

async function sell({ order, peerKey, keys, advance, progress, signal, meter }, { send, receive }) {
  const { context, listing: l, trade: t } = order;
  const { wrapping, sign, check } = await sessionKeys(keys.privateKey, peerKey, context);
  const { mac, draw } = await receive('hello');
  await check(mac, 'buyer', peerKey, keys.publicKey, draw);
  const source = order.sourceId ?? sellerId(t.seller, l.fingerprint);
  const sale = !order.input && order.rc2 && await sellerPacket(order, peerKey, draw, signal, meter);
  // 演示模式也不能把同一份原件或链接密文发给不同订单。输入和结果已经逐单保存。
  const separate = !order.rc2 && l.delivery !== 'result';
  const id = separate ? 'outgoing:' + context : source;
  let stored = sale ? sale.packet : await measure(meter, 'io', () => readLocal(id));
  if (!stored && separate) {
    const local = await measure(meter, 'io', () => readLocal(source));
    if (!local) throw new Error('此设备缺少本单文件，请在原设备上操作。');
    const file = await localSource(local, await readSecret(source, local), l.fingerprint, signal, meter);
    await saveLocalFile(file, l.fingerprint, t.seller, id, signal, meter);
    stored = await measure(meter, 'io', () => readLocal(id));
  }
  if (!stored) throw new Error('本机未找到加密文件，请重新选择原件');
  const { cipher, iv, digest: hash } = stored;
  const size = byteSize(cipher);
  if (!plainSize(size)) invalid();
  send({ type: 'header', size, iv, hash, mac: await sign('seller', peerKey, keys.publicKey, size, iv, hash) });
  meter?.update('正在等待接收方核对断点');
  let { offset } = await measure(meter, 'network', () => receive('offset'));
  meter?.update('');
  if (!Number.isInteger(offset) || offset < 0 || offset > size || (offset !== size && offset % block)) invalid();
  progress(offset, size);
  while (offset < size) {
    const end = Math.min(offset + block, size);
    const part = cipher.slice(offset, end);
    const bytes = part instanceof Blob ? await measure(meter, 'io', () => part.arrayBuffer()) : part;
    await measure(meter, 'network', async () => {
      for (let i = 0; i < bytes.byteLength; i += frame) send(bytes.slice(i, i + frame));
      if ((await receive('stored')).offset !== end) invalid();
    });
    offset = end;
    progress(offset, size);
  }
  meter?.update('');
  if ((await receive('verified')).hash !== hash) invalid();
  if (sale) {
    const { factor, secretHash, ext, fileName, keyHash, zk } = sale.details;
    const proof = await sealSale(order, sale, advance);
    const wrapped = await seal(wrapping, context + hash, utf8.encode(JSON.stringify({ factor, secretHash, ext, fileName, keyHash })));
    send({ type: 'package', iv: wrapped.iv, cipher: hex(wrapped.cipher) });
    if (zk) send(binary(zk).buffer);
    if ((await receive('prepared')).hash !== proof.packageHash) invalid();
    // 回执已确认买家落盘。最后的通知或本地回收失败不撤销交付。
    await markPrepared(context).catch(() => {});
    try { send({ type: 'done' }); } catch {}
    return;
  }
  const secret = await readSecret(id, stored);
  const proof = hex(random(32));
  const wrapped = await seal(wrapping, context + hash, utf8.encode(JSON.stringify({ ...secret, proof })));
  // 宿主在交钥匙前重新验证买方锁款或已确认付款，失败时不放行。
  if (order.input) await advance('checkInput');
  else await advance('release', hash, await digest(proof));
  send({ type: 'key', iv: wrapped.iv, cipher: hex(wrapped.cipher) });
  if ((await receive('accepted')).proof !== proof) invalid();
  if (separate) await removeLocal(id).catch(() => {});
  send({ type: 'done' });
}

async function buy({ order, peerKey, keys, advance, progress, signal, meter }, { send, receive }) {
  const { context, listing: l } = order;
  const { wrapping, sign, check } = await sessionKeys(keys.privateKey, peerKey, context);
  send({ type: 'hello', draw: keys.draw, mac: await sign('buyer', keys.publicKey, peerKey, keys.draw) });
  meter?.update('已连接，等待对方准备本单密文');
  const { size, iv, hash, mac } = await measure(meter, 'network', () => receive('header'));
  const length = plainSize(size);
  if (!length || (l.delivery === 'link' && length > 8192) ||
      !/^[a-f0-9]{64}$/.test(hash) || !/^[a-f0-9]{24}$/.test(iv)) invalid();
  await check(mac, 'seller', keys.publicKey, peerKey, size, iv, hash);
  const id = buyerId(context);
  meter?.update('正在检查本机断点');
  const chunks = await measure(meter, 'io', () => partials.list(id));
  if (chunks.some((c, i) => c.hash !== hash || c.offset !== i * block ||
      byteSize(c.data) !== Math.min(block, size - c.offset))) {
    await partials.clear(id);
    chunks.length = 0;
  }
  // 大文件只保留浏览器管理的 Blob 引用，断点也逐块复核，不构造整包的大数组。
  const large = length > legacy;
  const parts = [], sha = new SHA256();
  for (const { data } of chunks) {
    signal.throwIfAborted();
    const raw = data instanceof Blob ? await measure(meter, 'io', () => data.arrayBuffer()) : data;
    await measure(meter, 'crypto', () => sha.update(raw));
    parts.push(data);
    meter?.update('正在复核已保存的密文', sha.length, Math.min(size, chunks.length * block));
  }
  let offset = Math.min(size, chunks.length * block);
  meter?.update('');
  send({ type: 'offset', offset });
  progress(offset, size);
  while (offset < size) {
    const start = offset;
    const end = Math.min(offset + block, size);
    const bytes = new Uint8Array(end - start);
    await measure(meter, 'network', async () => {
      while (offset < end) {
        const data = await receive();
        if (data.byteLength !== Math.min(frame, end - offset)) invalid();
        bytes.set(new Uint8Array(data), offset - start);
        offset += data.byteLength;
      }
    });
    await measure(meter, 'crypto', () => sha.update(bytes));
    const data = large ? new Blob([bytes]) : bytes;
    await measure(meter, 'io', () => partials.put(id, start / block, { hash, offset: start, data }));
    parts.push(data);
    progress(offset, size);
    send({ type: 'stored', offset });
  }
  meter?.update('');
  if (sha.hex() !== hash) {
    await partials.clear(id);
    throw new Error('密文校验失败，已清除断点，请重试');
  }
  if (!order.rc2 && !order.input) await advance('lock', hash);
  send({ type: 'verified', hash });
  const wrapped = await receive(order.rc2 && !order.input ? 'package' : 'key');
  const plain = await unseal(wrapping, context + hash, { iv: wrapped.iv, cipher: binary(wrapped.cipher) });
  const { key, ext, fileName, proof, factor, secretHash, keyHash } = JSON.parse(new TextDecoder().decode(plain));
  const blob = new Blob(parts);
  const packet = { cipher: large ? blob : await blob.arrayBuffer(), iv, digest: hash };
  if (order.rc2 && !order.input) {
    const details = { factor, secretHash, sample: '', ext, fileName, receiver: keys.publicKey, draw: keys.draw };
    if (order.trade.proofPolicy) {
      if (!/^[0-9a-f]{64}$/.test(keyHash)) invalid();
      const bytes = await receive();
      if (bytes.byteLength !== 16224) invalid();
      Object.assign(details,{keyHash,zk:hex(bytes)});
    }
    const fields = await savePurchase(context, packet, details, advance, signal, meter);
    // 包已落盘，即使最后一次确认丢失，买家仍可独立决定是否锁款。
    try { send({ type: 'prepared', hash: fields.packageHash }); await receive('done'); } catch {}
    return { fields };
  }
  const file = await checkedFile(packet, { key, ext, fileName }, l.fingerprint, signal, meter);
  signal.throwIfAborted();
  meter?.update('正在保存本机加密副本');
  await measure(meter, 'io', () => cacheFile(id, packet, { key, ext, fileName, proof }));
  if (order.input) await advance('inputReceived', { inputFingerprint: l.fingerprint });
  else if (l.delivery !== 'link') await advance('accept', hash, proof);
  await partials.clear(id).catch(() => {});
  // 签收已落库，最后的通知丢失不撤销已验证的本地文件。
  try {
    send({ type: 'accepted', proof });
    await receive('done');
  } catch {}
  return file;
}

export function transferFile(channel, options) {
  if (options.order.rc2 && options.order.trade.status !== 'ordered') throw new Error('当前订单不允许重新传输');
  const io = pipe(channel, options.signal);
  if (options.order.waiting) throw new Error('卖家尚未准备结果');
  const sending = options.order.role === (options.order.input ? 'buyer' : 'seller');
  const work = sending ? sell(options, io) : buy(options, io);
  return work.finally(() => options.meter?.update(''));
}
