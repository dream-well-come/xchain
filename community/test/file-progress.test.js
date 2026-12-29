import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileProgress, transferProgress } from '../src/file-progress.js';
import { chunkFingerprint, datasetFile, fingerprintOf } from '../src/fingerprint.js';
import { checkedFile, hex, legacy, localSource, random, sealFile } from '../src/vault.js';

test('文件进度按阶段重置，读写、加解密和网络等待各自计时，失败也能结算耗时', async () => {
  const events = [];
  let now = 0;
  const meter = fileProgress(event => events.push(event), () => now);
  meter.update('核验', 0, 4);
  assert.equal(events.at(-1).percent, 0);
  await meter.measure('io', async () => { now += 200; });
  await meter.measure('crypto', () => { now += 300; });
  meter.update('核验', 4, 4);
  assert.equal(events.at(-1).percent, 100);
  meter.update('保存');
  assert.equal(events.at(-1).percent, null);
  await meter.measure('io', () => { now += 600; });
  await assert.rejects(meter.measure('network', () => { now += 1100; throw new Error('中断'); }), /中断/);
  meter.update('');
  assert.equal(events.at(-1).timing, '本机读写 0.8 秒 · 加解密与校验 0.3 秒 · 网络收发与等待 1.1 秒');
});

test('传输进度与准备进度交接时，不覆盖实时收发状态', () => {
  const status = {}, bar = {}, timing = {};
  const meter = transferProgress(bar, status, timing);
  meter.update('准备', 5, 10);
  assert.deepEqual(bar, { value: 50, hidden: false });
  assert.match(status.textContent, /准备.*50%/);
  meter.update('保存');
  assert.ok(bar.hidden);
  status.textContent = '正在传输密文';
  meter.update('');
  assert.equal(status.textContent, '正在传输密文');
});

test('失败或重试清除旧进度、上次用时和过时的等待文案', async () => {
  const status = {}, bar = {}, timing = {};
  const meter = transferProgress(bar, status, timing);
  meter.update('准备', 5, 10);
  await meter.measure('network', () => {});
  meter.reset();
  assert.equal(status.textContent, '');
  assert.deepEqual(bar, { value: 0, hidden: true });
  assert.equal(timing.textContent, '');
  assert.ok(timing.hidden);
  meter.update('重试', 1, 4);
  await meter.measure('io', () => {});
  meter.update('重试', 4, 4);
  assert.match(status.textContent, /重试.*100%/);
  assert.match(timing.textContent, /本机读写/);
  assert.doesNotMatch(timing.textContent, /网络收发/);
});

test('多成员打包进度使用所有成员原始字节总数，打包结果保持一致', async () => {
  const events = [];
  const meter = fileProgress(event => events.push(event));
  const files = [new File(['1'], 'a.txt'), new File(['23'], 'b.txt')];
  const zipped = await datasetFile(files, undefined, meter);
  assert.equal(events[0].percent, 0);
  assert.equal(events.at(-1).percent, 100);
  assert.match(events.at(-1).text, /打包数据集/);
  assert.deepEqual(await zipped.arrayBuffer(), await (await datasetFile(files)).arrayBuffer());
});

test('仅支持顺序读取的来源也能显示快照进度，同一来源只读一遍', async () => {
  const file = new File(['示例数据'], 'example.txt');
  let reads = 0;
  const source = { size: file.size, stream() { reads++; return file.stream(); } };
  const events = [];
  const actual = await fingerprintOf(source, 'stream-v1', undefined, null, fileProgress(e => events.push(e)));
  assert.equal(actual, await fingerprintOf(file, 'stream-v1'));
  assert.equal(reads, 1);
  assert.equal(events.at(-1).percent, 100);
});

test('逐块核验保持普通文件、ZIP 与流快照指纹兼容', async () => {
  const raw = new Uint8Array(256 * 1024 + 57).fill(19);
  const source = new Blob([raw]);
  for (const kind of ['sha256', 'dataset-v1', 'stream-v1']) {
    const check = chunkFingerprint(kind);
    await check.append(raw.subarray(0, 91));
    await check.append(raw.subarray(91));
    assert.equal(await check.snapshot(), await fingerprintOf(source, kind));
  }
  assert.throws(() => chunkFingerprint('link-v1'), /不支持/);
});

test('大文件逐单重加密每块只读一次，保留指纹核验和独立密钥', async () => {
  const bytes = new Uint8Array(legacy + 13);
  bytes[bytes.length - 1] = 7;
  const fingerprint = 'dataset-v1:' + createHash('sha256').update('DataSovereign/dataset-v1\0').update(bytes).digest('hex');
  const origin = new File([bytes], 'sample.zip');
  const [first, second] = await Promise.all([1, 2].map(async () => {
    const raw = random(32);
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    return { key, secret: { key: hex(raw), ext: 'zip' } };
  }));
  const original = await sealFile(first.key, fingerprint, origin);
  let reads = 0;
  const slice = original.cipher.slice.bind(original.cipher);
  original.cipher.slice = (...args) => { reads++; return slice(...args); };
  const source = await localSource(original, first.secret, fingerprint);
  assert.equal(reads, 0);
  const secondPacket = await sealFile(second.key, fingerprint, source);
  assert.equal(reads, Math.ceil(bytes.length / (4 * 1024 * 1024)));
  assert.notEqual(original.digest, secondPacket.digest);
  await assert.rejects(checkedFile(secondPacket, first.secret, fingerprint), /认证失败/);
  const saved = await checkedFile(secondPacket, second.secret, fingerprint);
  assert.equal(saved.size, bytes.length);
  assert.equal(saved.name, 'data.zip');
  assert.equal(new Uint8Array(await saved.slice(-1).arrayBuffer())[0], 7);
  await assert.rejects(sealFile(second.key, 'sha256:' + '00'.repeat(32), source), /指纹不符/);
});
