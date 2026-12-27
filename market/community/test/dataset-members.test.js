import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { datasetFile } from '../src/fingerprint.js';
import { datasetMembers, isDatasetZip } from '../src/dataset-members.js';

const collect = file => Array.fromAsync(datasetMembers(file));
const member = (name, data = '') => new File([data], name);

test('逐个读取本机整包，保留顺序、子目录、空文件和完整数据', async () => {
  const data = Buffer.alloc(3 * 1024 * 1024, 42);
  data[data.length - 1] = 0xff;
  const local = Object.assign(member('原件.csv', data), { webkitRelativePath: '私人目录/门店/原件.csv' });
  const zip = new File([await datasetFile([local, member('a.md'), member('b.txt', '甲\n乙')])], 'data.zip');
  zip.arrayBuffer = () => assert.fail('不能一次读取整包');
  const slice = zip.slice.bind(zip);
  zip.slice = (start, end) => {
    const part = slice(start, end);
    if (part.size > 65565) part.arrayBuffer = () => assert.fail('不能一次读取整个成员');
    return part;
  };
  const files = await collect(zip);
  assert.equal(await isDatasetZip(zip), true);
  assert.ok(files.every(file => file instanceof File));
  assert.deepEqual(files.map(file => file.name), ['a.md', 'b.txt', '门店/原件.csv']);
  assert.equal(files[0].size, 0);
  assert.equal(await files[1].text(), '甲\n乙');
  const hash = createHash('sha256');
  for await (const bytes of files[2].stream()) hash.update(bytes);
  assert.equal(hash.digest('hex'), createHash('sha256').update(data).digest('hex'));
});

test('单选探测核对完整目录、固定日期、属性、末项内容 CRC，取消和 I/O 出错不能当普通文件', async () => {
  const zip = await datasetFile([member('a.txt', 'abc'), member('b.txt', 'xyz')]);
  const bytes = Buffer.from(await zip.arrayBuffer());
  const central = bytes.readUInt32LE(bytes.length - 6);
  for (const indices of [[central - 1], [central + 4], [central + 36], [central + 38], [central + 14, 12],
    [central + 46 + 5 + 46]]) {
    const changed = Buffer.from(bytes);
    for (const i of indices) changed[i] ^= 1;
    assert.equal(await isDatasetZip(new Blob([changed])), false);
  }
  await assert.rejects(isDatasetZip(zip, AbortSignal.abort()), { name: 'AbortError' });
  zip.slice = () => { throw new Error('I/O'); };
  await assert.rejects(isDatasetZip(zip), /I\/O/);
});

test('仅接受连续的 STORE 文件和一致的目录，拒绝截断、错位、压缩和不安全路径', async () => {
  const zip = await datasetFile([member('a.txt', 'abc')]);
  const bytes = Buffer.from(await zip.arrayBuffer());
  const central = bytes.readUInt32LE(bytes.length - 6);
  for (const size of [0, 10, zip.size - 1]) await assert.rejects(collect(zip.slice(0, size)), /数据集/);
  for (const index of [0, 14, 18, 26, 30, central, central + 8, central + 10, central + 20,
    central + 24, central + 28, central + 30, central + 42, central + 46, bytes.length - 12, bytes.length - 6]) {
    const bad = Buffer.from(bytes);
    bad[index] ^= 1;
    await assert.rejects(collect(new Blob([bad])), /数据集/);
  }
  for (const path of ['../ab', 'A/NUL', 'C:/ab', 'a///a', 'a\\abc']) {
    const bad = Buffer.from(bytes);
    bad.write(path, 30);
    bad.write(path, central + 46);
    await assert.rejects(collect(new Blob([bad])), /数据集/);
  }
});

test('取消后不读取下一个文件', async () => {
  const zip = await datasetFile([member('a'), member('b')]);
  const controller = new AbortController();
  const iterator = datasetMembers(zip, controller.signal);
  assert.equal((await iterator.next()).value.name, 'a');
  controller.abort();
  await assert.rejects(iterator.next(), { name: 'AbortError' });
});
