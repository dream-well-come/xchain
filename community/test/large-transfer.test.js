import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { MAX_FILE_BYTES, fingerprintOf } from '../src/fingerprint.js';
import { checkedFile, digest, hex, plainSize, random, sealFile } from '../src/vault.js';
import { commitments, encryptOrder, openOrder } from '../src/rc2-package.js';

const MiB = 1024 ** 2;
const part = 4 * MiB;
const oldMax = 32 * MiB;
const limit = 2 ** 31;

test('2 GiB 限制按明文判断，识别旧包、每块认证开销和不可能的末块长度', () => {
  assert.equal(MAX_FILE_BYTES, limit);
  assert.equal(plainSize(17), 1);
  assert.equal(plainSize(oldMax + 16), oldMax);
  for (const n of [oldMax + 1, oldMax + part, oldMax + part + 1, limit - 1, limit]) {
    assert.equal(plainSize(n + Math.ceil(n / part) * 16), n);
  }
  for (const size of [NaN, Infinity, null, '100', 0, 16, oldMax + 17, oldMax + 9 * 16,
    9 * (part + 16) + 1, limit + 512 * 16 + 1]) assert.equal(plainSize(size), 0);
});

test('分块 AES-GCM 验证首尾、块序和长度，支持取消，超限不读取文件', async () => {
  const key = random(32), secret = { key:hex(key), ext:'bin' };
  const aes = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const noRead = () => assert.fail('不应一次读取整份大文件');
  await assert.rejects(sealFile(aes, '', { size:limit + 1, arrayBuffer:noRead }), /2 GiB/);
  const file = new File([new Uint8Array(oldMax), 'tail'], 'a.bin');
  file.arrayBuffer = noRead;
  const fp = await fingerprintOf(file);
  const packet = await sealFile(aes, fp, file);
  assert.equal(plainSize(packet.cipher.size), file.size);
  assert.equal(await digest(packet.cipher), packet.digest);
  const whole = await checkedFile(packet, secret, fp);
  assert.equal(whole.size, file.size);
  assert.equal(await whole.slice(-4).text(), 'tail');
  const bytes = packet.cipher, step = part + 16;
  const swapped = new Blob([bytes.slice(step, 2 * step), bytes.slice(0, step), bytes.slice(2 * step)]);
  for (const cipher of [swapped, bytes.slice(0, -1), new Blob([bytes.slice(0, -1), Uint8Array.of((new Uint8Array(await bytes.slice(-1).arrayBuffer()))[0] ^ 1)])]) {
    await assert.rejects(checkedFile({ ...packet, cipher }, secret, fp), /认证失败/);
  }
  await assert.rejects(checkedFile(packet, secret, fp, AbortSignal.abort()), { name:'AbortError' });
  await assert.rejects(sealFile(aes, fp, file, AbortSignal.abort()), { name:'AbortError' });
});

test('RC2 大文件订单的密文摘要、专属包和领取后复核兼容跨块尾部', async () => {
  const raw = new Uint8Array(oldMax + 1);
  raw[oldMax] = 17;
  const file = new File([raw], 'data.csv');
  const fingerprint = 'sha256:' + createHash('sha256').update(raw).digest('hex');
  const order = { context:'large-rc2', listing:{ fingerprint } };
  const { packet, details } = await encryptOrder(order, file, '04' + '12'.repeat(64), 1);
  const intent = await commitments(order.context, packet, details);
  assert.equal(intent.digest, packet.digest);
  assert.equal(intent.digest, createHash('sha256').update(new Uint8Array(await packet.cipher.arrayBuffer())).digest('hex'));
  const { file: result } = await openOrder(order, packet, details, details.secret);
  assert.equal(result.size, raw.length);
  assert.equal(new Uint8Array(await result.slice(-1).arrayBuffer())[0], 17);
  await assert.rejects(openOrder({ ...order, context:'other' }, packet, details, details.secret), /认证失败/);
});
