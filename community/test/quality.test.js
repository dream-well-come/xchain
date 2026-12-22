import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectQuality } from '../src/quality.js';

const values = report => Object.fromEntries(report.metrics.map(m => [m.label, m.value]));

test('未勾选质量时，仍可独立提取表头与字段，不生成质量指标', () => {
  for (const [text, ext] of [['城市,数量\n北京,1', 'csv'], ['[{"城市":"北京"},{"数量":1}]', 'json']]) {
    const report = inspectQuality(text, ext, false);
    assert.deepEqual(report.fields, ['城市', '数量']);
    assert.deepEqual(report.metrics, []);
  }
});

test('CSV 处理 BOM、引号内分隔符和换行、转义双引号及短行，不返回记录值', () => {
  const row = '"杭州,分店","顾客说""好""\n复购",0';
  const report = inspectQuality('\uFEFF门店,评价,折扣\r\n' + row + '\r\n' + row + '\r\n\r\n上海, ', 'csv');
  assert.deepEqual(report.fields, ['门店', '评价', '折扣']);
  assert.equal(report.count, 3);
  assert.deepEqual(values(report), { 字段填充率: '77.8%', 结构一致率: '66.7%', 重复率: '33.3%' });
  assert.doesNotMatch(JSON.stringify(report), /上海|杭州|复购|顾客/);
});

test('TSV 的多余列不提高填充率，保留行末空列及全空记录', () => {
  const report = inspectQuality('编号\t标签\n"一\t号"\t\t多余\n\t\n二\t', 'tsv');
  assert.equal(report.count, 3);
  assert.deepEqual(values(report), { 字段填充率: '33.3%', 结构一致率: '66.7%', 重复率: '0.0%' });
  assert.match(inspectQuality('a,a,\n1,2,3', 'csv').note, /字段名/);
});

test('JSON 数组与逐行 JSON 以字段并集为基准，false 和 0 有效，键顺序不影响查重', () => {
  const rows = [{ id: 0, flag: false }, { flag: false, id: 0 }, { flag: '  ' }, { id: null, file: '私有值' }];
  const lines = rows.map(row => JSON.stringify(row)).join('\r\n\r\n');
  for (const [text, ext] of [[JSON.stringify(rows), 'json'], [lines, 'jsonl'], [lines, 'ndjson']]) {
    const report = inspectQuality(text, ext);
    assert.equal(report.count, 4);
    assert.deepEqual(values(report), { 字段填充率: '41.7%', 结构一致率: '0.0%', 重复率: '25.0%' });
    assert.doesNotMatch(JSON.stringify(report), /私有值/);
  }
});

test('文本按去空白的非空行查重，最后一个换行符不另算一行', () => {
  for (const ext of ['txt', 'md', 'log']) {
    const report = inspectQuality('新客\r\n\t \r\n老客\r\n  新客 \r\n', ext);
    assert.equal(report.count, 3);
    assert.deepEqual(values(report), { 空行率: '25.0%', 重复率: '33.3%' });
  }
});

test('长整数标识不因精度损失误报重复，极少量缺失不会展示为完全填充', () => {
  const report = inspectQuality('[{"id":246810121416182101},{"id":246810121416182102}]', 'json');
  assert.equal(values(report).重复率, '0.0%');
  const rows = inspectQuality('a,b\n' + '1,2\n'.repeat(3000) + '3,', 'csv');
  assert.equal(values(rows).字段填充率, '>99.9%');
  assert.match(rows.metrics[0].detail, /6001\/6002/);
});

test('空内容、无字段、损坏文件及不支持的类型给出提示，不生成部分结果或泄露片段', () => {
  for (const [text, ext] of [
    [' \n ', 'txt'], ['标题,日期', 'csv'], ['[]', 'json'], ['[{}]', 'json'],
    ['姓名\n小明\n"私有值', 'csv'], ['姓名\n"私有值"错误', 'tsv'],
    ['[{"a":"私有值"},null]', 'json'], ['{"a":1}\n私有值', 'jsonl'], ['私有值', 'xlsx'],
  ]) {
    const report = inspectQuality(text, ext);
    assert.deepEqual(report.metrics, []);
    assert.ok(report.note);
    assert.doesNotMatch(JSON.stringify(report), /私有值/);
  }
});
