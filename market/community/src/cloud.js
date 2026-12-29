import { ephemeral, transferKeys, wrapKey, sealSale, savePurchase } from './transfer.js';
import { sellerPacket, commitments } from './rc2-package.js';
import { binary, hex, seal, unseal, byteSize, digest, legacy, plainSize } from './vault.js';
import { deliveryURL } from './source.js';

// 云盘仅托管逐单密文。下载地址和钥匙包一同加密给买家，领款秘密走独立托管通道。
const scope = (order, draw) => JSON.stringify(['ds-cloud-v1', order.context, draw]);

export async function cloudSale(order, advance, signal, meter) {
  const { receiver, draw } = await advance('cloudReceiver');
  if (!receiver) return null;
  const sale = await sellerPacket(order, receiver, draw, signal, meter);
  const { cipher, digest, iv } = sale.packet;
  const { factor, secretHash, ext, fileName, keyHash, zk } = sale.details;
  return {
    file: new Blob([cipher], { type: 'application/octet-stream' }),
    async publish(input) {
      const info = { url: deliveryURL(input), size: byteSize(cipher), digest, iv, factor, secretHash, ext, fileName, keyHash, zk };
      const sender = await ephemeral();
      const context = scope(order, draw);
      const key = await wrapKey(sender.privateKey, receiver, context);
      const wrapped = await seal(key, context, new TextEncoder().encode(JSON.stringify(info)));
      await sealSale(order, sale, advance, { sender: sender.publicKey, iv: wrapped.iv, cipher: hex(wrapped.cipher) });
    },
  };
}

export async function cloudPurchase(order, advance, signal, meter) {
  const { publicKey: receiver, privateKey, draw } = await transferKeys(order);
  const { cloud } = await advance('cloudRequest', { receiver, draw });
  if (!cloud) return null;
  const context = scope(order, draw);
  const key = await wrapKey(privateKey, cloud.sender, context);
  const raw = await unseal(key, context, { iv: cloud.iv, cipher: binary(cloud.cipher) });
  const { url, size, digest: hash, iv, factor, secretHash, ext, fileName, keyHash, zk } = JSON.parse(new TextDecoder().decode(raw));
  if (order.trade.proofPolicy && (!keyHash || !zk)) throw Error('云盘交付证明缺失，已停止接收');
  const length = plainSize(size);
  if (!length || !/^[0-9a-f]{64}$/.test(hash) || !/^[0-9a-f]{24}$/.test(iv)) throw new Error('云盘密文参数无效');
  const details = { receiver, draw, factor, secretHash, ext, fileName, keyHash, zk, sample: '' };
  // 展示外部地址前先核对本单承诺。下载后还要独立核对密文字节，再复核最新签单。
  await advance('verify', await commitments(order.context, { iv, digest: hash }, details));
  return {
    url: deliveryURL(url), size,
    async receive(file) {
      if (file?.size !== size) throw new Error('密文长度不符，请选择本单完整下载的密文');
      const cipher = length > legacy ? file : await file.arrayBuffer();
      if (await digest(cipher, signal, meter) !== hash) throw new Error('密文校验失败，请重新下载或选择本单密文');
      const fields = await savePurchase(order.context, { cipher, iv, digest: hash }, details, advance, signal, meter);
      return { fields };
    },
  };
}
