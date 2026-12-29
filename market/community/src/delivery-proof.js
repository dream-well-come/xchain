// One proof worker at a time per tab. Only the seller's worker receives a secret.
// The verifier derives all public inputs from the buyer's own packet and order.
import { binary, byteSize, digest, hex } from './vault.js';

import { measure } from './file-progress.js';

let running = Promise.resolve();
function work(input, signal) {
  const job = running.then(() => new Promise((resolve,reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(new URL('../proof/browser.js', import.meta.url), {type:'module'});
    const abort = () => finish(false);
    const timer = setTimeout(abort, 360000);
    function finish(result) {
      clearTimeout(timer);
      worker.terminate();
      signal?.removeEventListener('abort', abort);
      if (result) resolve(result);
      else reject(signal?.reason || Error('交付证明无效或验证器不可用，已停止本单操作。请保留原件与订单。'));
    }
    signal?.addEventListener('abort',abort,{once:true});
    worker.onerror = abort;
    worker.onmessageerror = abort;
    worker.onmessage = e => finish(e.data);
    worker.postMessage(input);
  }));
  running = job.catch(() => {});
  return job;
}

export function proofFields(context, packet, fingerprint, {factor,secretHash,keyHash}) {
  if (![factor,secretHash,keyHash].every(x => typeof x==='string' && /^[0-9a-f]{64}$/.test(x))) throw Error('本单缺少有效的钥匙承诺');
  const fields = {context, factor:binary(factor), secretHash:binary(secretHash), keyHash:binary(keyHash)};
  if (byteSize(packet.cipher) === 32 && /^sha256:[0-9a-f]{64}$/.test(fingerprint)) {
    if (!(packet.cipher instanceof ArrayBuffer) || !/^[0-9a-f]{24}$/.test(packet.iv)) throw Error('本单密文格式错误');
    Object.assign(fields, {iv:binary(packet.iv), fp:binary(fingerprint.slice(7)), packet:new Uint8Array(packet.cipher)});
  }
  return fields;
}

export async function proveDelivery(context, packet, fp, details, file, rawKey, signal, meter) {
  const keyHash = await digest(rawKey);
  const fields = proofFields(context,packet,fp,{...details,keyHash});
  meter?.update(fields.packet ? '正在生成小文件完整证明' : '正在生成钥匙关联证明，请保持页面开启');
  const plain = fields.packet && new Uint8Array(await file.arrayBuffer());
  const proof = await measure(meter, 'crypto', () => work({...fields, secret:binary(details.secret), plain},signal));
  if (!(proof instanceof Uint8Array) || proof.length !== 16224) throw Error('生成的交付证明长度不符');
  return {keyHash,zk:hex(proof)};
}

export async function verifyDelivery(context, packet, fp, details, signal, meter) {
  if (typeof details.zk!=='string' || !/^[a-f0-9]{32448}$/.test(details.zk)) throw Error('本单缺少有效的交付证明，已停止付款');
  const fields = proofFields(context,packet,fp,details);
  meter?.update('正在本机独立核验交付证明，请保持页面开启');
  if (await measure(meter, 'crypto', () => work({...fields,proof:binary(details.zk)},signal))!==true) throw Error('本单交付证明未通过');
  return fields.packet ? 'full' : 'key';
}
