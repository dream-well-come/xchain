import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { createStreamFingerprint, datasetFile, fingerprintOf, hashBlob, MAX_FILE_BYTES } from '../src/fingerprint.js';
import { SHA256 } from '../src/sha256.js';
import { readFile } from '../src/source.js';

const digest = (...parts) => parts.reduce((h, part) => h.update(part), createHash('sha256')).digest();
const sample = (path, text) => Object.assign(new File([text], path.split('/').at(-1)), { webkitRelativePath: path });

test('整体指纹可对交付 ZIP 复算，选取顺序、时间和本地根目录不影响结果', async () => {
  const a = sample('私人目录/记录/一.txt', '一'), b = sample('私人目录/二.csv', '二');
  const file = await datasetFile([b, a]);
  const { fingerprint, text } = await readFile(file, 'dataset-v1');
  assert.equal(text, undefined);
  const bytes = Buffer.from(await file.arrayBuffer());
  assert.equal(fingerprint, 'dataset-v1:' + digest('DataSovereign/dataset-v1\0', bytes).toString('hex'));
  assert.equal(await fingerprintOf(new File([bytes], 'download.zip'), 'dataset-v1'), fingerprint);
  assert.notEqual(fingerprint, await fingerprintOf(file));
  assert.equal(bytes.includes('私人目录'), false);
  const firstName = bytes.subarray(30, 30 + bytes.readUInt16LE(26));
  assert.equal(firstName.toString(), '二.csv');
  assert.equal(bytes.readUInt32LE(14), crc32(Buffer.from('二')));
  assert.equal(bytes.readUInt16LE(bytes.length - 12), 2);
  const fp = async files => fingerprintOf(await datasetFile(files), 'dataset-v1');
  assert.equal(await fp([sample('其他目录/记录/一.txt', '一'), b]), fingerprint);
  assert.notEqual(await fp([sample('私人目录/记录/一.txt', '三'), b]), fingerprint);
  assert.notEqual(await fp([sample('私人目录/一.txt', '一'), b]), fingerprint);
  assert.notEqual(await fp([a]), fingerprint);
});

test('拒绝危险名称、重名、超限和已取消的打包，不会跳过文件后仍然发布', async () => {
  for (const name of ['../x', 'a/../../b', 'C:\\data.txt', '/root', 'a//b', 'a\0b', 'a/con.txt']) {
    await assert.rejects(datasetFile([new File(['1'], name)]), /不安全/);
  }
  for (const pair of [['A.csv', 'a.csv'], ['e\u0301', 'é']]) {
    await assert.rejects(datasetFile(pair.map(name => new File(['x'], name))), /重复/);
  }
  await assert.rejects(datasetFile([sample('root/a', '1'), sample('root/A/file', '2')]), /文件夹/);
  await assert.rejects(datasetFile([]), /数据集/);
  await assert.rejects(datasetFile([{ size: MAX_FILE_BYTES, name: 'max' }]), /2 GiB/);
  await assert.rejects(datasetFile([new File(['abc'], 'a')], AbortSignal.abort()), { name: 'AbortError' });
  await assert.rejects(fingerprintOf(new File(['abc'], 'a'), 'other'), /不支持/);
});

test('2 GiB 包含边界，最大尺寸开始读取，超一字节直接拒绝，ZIP 计入头和目录', async () => {
  assert.equal(MAX_FILE_BYTES, 2147483648);
  const read = size => ({ size, name: 'a', slice(start, end) {
    assert.equal(start, 0);
    assert.ok(end <= 2 * 1024 * 1024);
    throw new DOMException('cancel', 'AbortError');
  } });
  await assert.rejects(fingerprintOf(read(MAX_FILE_BYTES)), { name:'AbortError' });
  await assert.rejects(fingerprintOf(read(MAX_FILE_BYTES + 1)), /2 GiB/);
  await assert.rejects(datasetFile([read(MAX_FILE_BYTES - 100)]), { name:'AbortError' });
  await assert.rejects(datasetFile([read(MAX_FILE_BYTES - 99)]), /2 GiB/);
});

test('标准 SHA-256 独立复核分包、块尾补位和视图偏移', () => {
  for (const size of [0, 1, 55, 56, 63, 64, 65, 119, 120, 127, 128, 129, 4097]) {
    const bytes = Buffer.alloc(size + 3, 0x9d).subarray(3);
    const expected = digest(bytes).toString('hex');
    for (const step of [1, 13, 64, 197]) {
      const state = new SHA256();
      for (let i = 0; i < size; i += step) state.update(bytes.subarray(i, i + step));
      assert.equal(state.hex(), expected);
    }
  }
});

test('大文件禁止一次性读取，分片 SHA-256 及 ZIP 的 CRC32 与标准实现相同', async () => {
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 57, 0xab);
  const file = new File([bytes], 'a');
  file.arrayBuffer = assert.fail;
  assert.equal(await hashBlob(file), digest(bytes).toString('hex'));
  const zip = await datasetFile([file]);
  const header = Buffer.from(await zip.slice(0, 31).arrayBuffer());
  assert.equal(header.readUInt32LE(14), crc32(bytes));
  assert.equal(header.readUInt32LE(18), bytes.length);
  const expected = digest('DataSovereign/dataset-v1\0', header, bytes, Buffer.from(await zip.slice(31 + bytes.length).arrayBuffer()));
  assert.equal(await fingerprintOf(zip, 'dataset-v1'), 'dataset-v1:' + expected.toString('hex'));
  const task = new AbortController();
  const pending = hashBlob(file, task.signal);
  task.abort();
  await assert.rejects(pending, { name:'AbortError' });
});

test('流快照固定测试向量、按原序增量追加，快照不改变后续结果', async () => {
  const stream = createStreamFingerprint();
  await assert.rejects(stream.snapshot(), /为空/);
  await stream.append(Buffer.from('abc'));
  const one = await stream.snapshot();
  assert.equal(one, 'stream-v1:ee074b74a0a3529e4d44e37c79f0d2739b5c8e5c7ec7786d98e097df5f9f8873');
  assert.equal(await stream.snapshot(), one);
  await stream.append(Buffer.from('def'));
  const two = await stream.snapshot();
  assert.notEqual(two, one);
  assert.equal(two, await fingerprintOf(new File(['abcdef'], 'one'), 'stream-v1'));
  assert.notEqual(two, await fingerprintOf(new File(['defabc'], 'two'), 'stream-v1'));
  assert.notEqual(two, await fingerprintOf(new File(['abcdef'], 'one')));
});

test('流式固定边界跨两块及尾部，网络分包无关，独立重算链头与总长度', async () => {
  const block = 256 * 1024;
  const bytes = Buffer.concat([Buffer.alloc(block, 1), Buffer.alloc(block, 2), Buffer.from('尾')]);
  const head = digest(digest(Buffer.alloc(32), bytes.subarray(0, block)), bytes.subarray(block, block * 2));
  const expected = n => 'stream-v1:' + digest('DataSovereign/stream-v1\0' + n + '\0', head, bytes.subarray(2 * block, n)).toString('hex');
  const stream = createStreamFingerprint();
  await stream.append(bytes.subarray(0, block - 2));
  await stream.append(bytes.subarray(block - 2, 2 * block));
  assert.equal(await stream.snapshot(), expected(2 * block));
  await stream.append(bytes.subarray(2 * block));
  assert.equal(await stream.snapshot(), expected(bytes.length));
  assert.equal(await fingerprintOf(new File([bytes], 'data'), 'stream-v1'), expected(bytes.length));
  bytes[block - 1] ^= 1;
  assert.notEqual(await fingerprintOf(new File([bytes], 'data'), 'stream-v1'), expected(bytes.length));
});

test('流快照只分析当前已收数据，追加得到的指纹与买方校验相同', async () => {
  const first = new File(['门店,销售额\n甲,10\n'], 'data.csv');
  const part = new File(['乙,20'], '2.csv');
  const stream = createStreamFingerprint();
  const initial = await readFile(first, 'stream-v1', { stream });
  const whole = new File([first, part], first.name);
  const next = await readFile(whole, 'stream-v1', { stream, part });
  assert.equal(initial.text, '门店,销售额\n甲,10\n');
  assert.equal(next.text, initial.text + '乙,20');
  assert.notEqual(initial.fingerprint, next.fingerprint);
  assert.equal(next.fingerprint, await fingerprintOf(whole, 'stream-v1'));
});
