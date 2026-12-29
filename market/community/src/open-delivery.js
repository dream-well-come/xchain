import { checkedFile, binary, digest, hex } from './vault.js';

export async function fileKey(context, factor, secret) {
  const base = await crypto.subtle.importKey('raw', binary(factor), 'HKDF', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: binary(secret),
    info: new TextEncoder().encode(context) }, base, 256);
}

export async function openOrder(order, packet, { factor, secretHash, ext, keyHash, fileName }, secret, signal, meter) {
  if (typeof secret !== 'string' || !/^[a-f0-9]{64}$/.test(secret) || await digest(binary(secret)) !== secretHash) throw new Error('领取秘密与本单承诺不匹配');
  const saved = { key: hex(await fileKey(order.context, factor, secret)), ext };
  if (fileName !== undefined) saved.fileName = fileName;
  if (keyHash !== undefined && await digest(binary(saved.key)) !== keyHash) throw Error('领取后派生的钥匙与付款前承诺不符');
  const file = await checkedFile(packet, saved, order.listing.fingerprint, signal, meter);
  return { file, saved };
}
