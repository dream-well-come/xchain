import test from 'node:test';
import assert from 'node:assert/strict';
import { datasetFile, fingerprintOf } from '../src/fingerprint.js';
import { extractSample } from '../src/extract-sample.js';
import { checkedSample, MAX_SAMPLE_BYTES } from '../src/sample.js';
import { dialog } from '../src/dialogs.js';

async function sample(name, content, rate = 50, kind = 'sha256') {
  const file = new File([content], name);
  const result = await extractSample(file, await fingerprintOf(file, kind), rate);
  assert.deepEqual(checkedSample(result), result);
  return result;
}

test('大文件可发布，抽样单独限 32 MiB，超出限制不得先读原件', async () => {
  const state = { did:'S', assets:[], trades:[], listings:[], identities:[] };
  const asset = { title:'大文件', fingerprint:'sha256:' + 'a'.repeat(64) };
  const file = { size:32 * 1024 ** 2 };
  const publish = () => dialog(state, 'list', '', '', null, { asset, file });
  assert.doesNotMatch(publish(), /data-sample disabled/);
  file.size++;
  assert.match(publish(), /data-sample disabled/);
  assert.match(publish(), /class="primary">确认发布/);
  await assert.rejects(extractSample(file, asset.fingerprint, 0.01), /32 MiB/);
});

test('表头不占比例，CSV 保留引号、换行、转义和空列，TSV 流快照按记录抽样', async () => {
  const csv = '\ufeff名称,备注\r\n甲,1\r\n乙,"a,b\n""c"""\n\n丙,3\n丁,';
  const expected = { rate: 50, unit: '条', total: 4, count: 2, text: '名称,备注\n乙,"a,b\n""c"""\n丁,' };
  assert.deepEqual(await sample('one.CSV', csv), expected);
  assert.deepEqual(await sample('two.csv', csv), expected);
  assert.deepEqual(await sample('流.tsv', 'a\tb\r1\t2\r 3\t4\r', 50, 'stream-v1'),
    { rate: 50, unit: '条', total: 2, count: 1, text: 'a\tb\n 3\t4' });
});

test('JSON 与逐行 JSON 保留被选记录的长数字和嵌套内容，拒绝异常记录', async () => {
  const row = '{"id": 9007199254740993123, "note": ["x,\\"y",{"value":1.00}]}';
  for (const [ext, data] of [['json', '[{},' + row + ']'], ['jsonl', '{}\n' + row], ['ndjson', '{}\n\n' + row]]) {
    assert.deepEqual(await sample('a.' + ext, data), { rate: 50, unit: '条', total: 2, count: 1, text: row });
  }
  await assert.rejects(sample('a.csv', 'a,b\nx,"y\n2,3'), /引号/);
  await assert.rejects(sample('a.json', '{}'), /JSON/);
  await assert.rejects(sample('a.json', '[{},]'), /JSON/);
  await assert.rejects(sample('a.jsonl', 'bad\n{}'), /JSON/);
});

test('非空行等距取样，单行文本按 Unicode 码点截取连续片段，二进制按字节展示', async () => {
  const text = Array.from({ length: 10 }, (_, i) => String(i)).join('\n\n');
  assert.deepEqual(await sample('a.log', text, 29.99), { rate: 29.99, unit: '行', total: 10, count: 2, text: '2\n7' });
  assert.deepEqual(await sample('a.txt', '甲🍎🌾丁\n'), { rate: 50, unit: '字符', total: 4, count: 2, text: '🍎🌾' });
  assert.deepEqual(await sample('a.bin', new Uint8Array([0, 1, 255, 128])),
    { rate: 50, unit: '字节', total: 4, count: 2, text: '0180' });
});

test('整包只在按路径排序后的文件内容中抽样，文件名、目录和 ZIP 字段不计入', async () => {
  const zip = await datasetFile([new File(['efgh'], '私人目录/b.txt'), new File(['abcd'], '私人目录/a.txt')]);
  assert.deepEqual(await sample('dataset.zip', zip, 50, 'dataset-v1'),
    { rate: 50, unit: '行', total: 2, count: 1, text: 'efgh' });
  const binary = await datasetFile([new File(['efgh'], '私人目录/b.bin'), new File(['abcd'], '私人目录/a.bin')]);
  assert.deepEqual(await sample('dataset.zip', binary, 50, 'dataset-v1'),
    { rate: 50, unit: '字节', total: 8, count: 4, text: Buffer.from('bdfh').toString('hex') });
  await assert.rejects(sample('a.zip', 'bad', 50, 'dataset-v1'), /整包/);
  const bad = new Uint8Array(await zip.arrayBuffer());
  bad[8] = 8;
  await assert.rejects(sample('a.zip', bad, 50, 'dataset-v1'), /整包/);
});

test('经验包可读抽样优先正文，略过清单、二进制、乱码和空行，只有 JSON 时也能展示文本', async () => {
  const manifest = new File(['{\n  "name": "私密元数据",\n  "count": 1\n}'], 'manifest.json');
  const zip = await datasetFile([
    manifest, new File(['标题\n\n案例一\r\n案例二'], 'PRIVATE/experience.MD'),
    new File(['经验总结'], 'skill.md'), new File(['二进制'], 'a.bin'),
    new File(['含空字节\0'], 'a.txt'), new File([new Uint8Array([254])], 'b.log'),
  ]);
  assert.deepEqual(await sample('dataset.zip', zip, 50, 'dataset-v1'),
    { rate: 50, unit: '行', total: 4, count: 2, text: '案例一\n经验总结' });
  const onlyJSON = await datasetFile([manifest]);
  assert.deepEqual(await sample('dataset.zip', onlyJSON, 25, 'dataset-v1'),
    { rate: 25, unit: '行', total: 4, count: 1, text: '  "count": 1' });
  const single = await datasetFile([new File(['甲🍎🌾丁'], 'experience.md')]);
  assert.deepEqual(await sample('dataset.zip', single, 50, 'dataset-v1'),
    { rate: 50, unit: '字符', total: 4, count: 2, text: '🍎🌾' });
});

test('原件指纹、比例、最小数量与 UTF-8 容量边界，超限不自动改比例或泄露全部数据', async () => {
  const file = new File(['1\n2\n3'], 'a.txt');
  await assert.rejects(extractSample(file, 'sha256:' + '0'.repeat(64), 50), /指纹/);
  for (const rate of [0, 100, 50.555, -1, NaN, '50']) await assert.rejects(sample('a.txt', 'abcd', rate), /比例/);
  await assert.rejects(sample('a.txt', 'abc', 1), /比例/);
  await assert.rejects(sample('a.csv', 'name,id\n甲,1', 99.99), /不足/);
  await assert.rejects(sample('a.txt', new Uint8Array([255, 254])), /UTF-8/);
  const big = '文'.repeat(Math.floor(MAX_SAMPLE_BYTES / 3));
  assert.equal((await sample('a.txt', '省略\n' + big)).text, big);
  await assert.rejects(sample('a.txt', '省略\n' + big + '文'), /降低抽样比例/);
});
