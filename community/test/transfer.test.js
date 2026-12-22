import test from 'node:test';
import assert from 'node:assert/strict';
import { seal, unseal, checkedFile, hex, random } from '../src/vault.js';
import { orderOf, ephemeral, wrapKey, transferFile } from '../src/transfer.js';
import { fingerprintOf } from '../src/fingerprint.js';

test('订单只认成交双方、正确挂单和价格，待确认、失败与只给结果均不传原件', () => {
  const listing = { id: 'L', price: '300', seller: 'S', delivery: 'key', fingerprint: 'sha256:' + 'ab'.repeat(32) };
  const trade = { id: 'T', listingId: 'L', amount: '300', txId: 'TX', buyer: 'B', seller: 'S', status: 'ordered', height: 0, index: 0 };
  const order = (did, patch) => orderOf({ did, trades: [{ ...trade, ...patch }], listings: [listing] }, 'T');
  assert.equal(order('B').context, order('S').context);
  assert.notEqual(order('B').context, order('B', { txId: 'new' }).context);
  assert.throws(() => order('third'));
  for (const patch of [{ status: 'failed' }, { status: 'pending' }, { amount: '100' }, { seller: 'X' },
    { delivery: 'result' }, { listingId: 'missing' }]) assert.throws(() => order('B', patch));
});

test('只有对应的临时密钥及订单能解开密钥包，错单和密文篡改都会失败', async () => {
  const [s, b, x] = await Promise.all([ephemeral(), ephemeral(), ephemeral()]);
  const k = await wrapKey(s.privateKey, b.publicKey, 'order');
  const raw = random(48);
  const wrapped = await seal(k, 'hash', raw);
  const own = await wrapKey(b.privateKey, s.publicKey, 'order');
  assert.deepEqual(new Uint8Array(await unseal(own, 'hash', wrapped)), raw);
  for (const [key, order] of [[x.privateKey, 'order'], [b.privateKey, 'other']]) {
    await assert.rejects(unseal(await wrapKey(key, s.publicKey, order), 'hash', wrapped), /认证失败/);
  }
  await assert.rejects(unseal(own, 'wrong', wrapped), /认证失败/);
  new Uint8Array(wrapped.cipher)[0] ^= 1;
  await assert.rejects(unseal(own, 'hash', wrapped), /认证失败/);
});

test('自动配对的买方证明不能换订单、冒用另一个买家或复用到新连接', async () => {
  const [buyer, seller, other] = await Promise.all([ephemeral(), ephemeral(), ephemeral()]);
  const order = { role: 'buyer', context: 'order', trade: {}, listing: {} };
  const controller = new AbortController();
  const channel = new EventTarget();
  let hello;
  channel.send = data => { hello = data; controller.abort(); };
  await assert.rejects(transferFile(channel, { order, keys: buyer, peerKey: seller.publicKey,
    signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(Object.keys(JSON.parse(hello)).sort(), ['mac', 'type']);
  for (const [context, keys, peerKey] of [['other', seller, buyer.publicKey],
    ['order', seller, other.publicKey], ['order', other, buyer.publicKey]]) {
    const peer = new EventTarget();
    const attempt = transferFile(peer, { order: { ...order, context, role: 'seller' },
      keys, peerKey, signal: new AbortController().signal, advance: assert.fail });
    peer.onmessage({ data: hello });
    await assert.rejects(attempt, /传输数据或顺序异常/);
  }
});

test('解密有效但原文与登记指纹不符时仍禁止签收，危险扩展名改为 bin', async () => {
  const raw = random(30), secret = { key: hex(random(32)), ext: 'exe' };
  const key = await crypto.subtle.importKey('raw', Buffer.from(secret.key, 'hex'), 'AES-GCM', false, ['encrypt']);
  const fp = await fingerprintOf(new Blob([raw]));
  const stored = await seal(key, fp, raw);
  const file = await checkedFile(stored, secret, fp);
  assert.equal(file.name, 'data.bin');
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), raw);
  const tampered = await seal(key, fp, random(30));
  await assert.rejects(checkedFile(tampered, secret, fp), /指纹不符/);
});
