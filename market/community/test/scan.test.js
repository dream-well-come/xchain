import assert from 'node:assert/strict';
import test from 'node:test';
import { scanContent } from '../src/scan.js';
import { inspectQuality } from '../src/quality.js';

const utf8 = new TextEncoder();
function scan(text, extension, opts = {}, step = 3) {
  const data = typeof text === 'string' ? utf8.encode(text) : text;
  let i = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (i >= data.length) return controller.close();
      controller.enqueue(data.subarray(i, i += step));
    },
  });
  return scanContent({ stream, extension, ...opts });
}

test('跨 UTF-8 和 CRLF、引号换行、JSON 转义与嵌套边界均与整文件统计一致', async () => {
  const csv = '\uFEFF门店,评价,单价\r\n"杭州,分店","好""评\n复购",0\r\n上海, \r"杭州,分店","好""评\n复购",0';
  const json = ['{"有货":false,"说明":"\\\\"}, {"有货":false,"说明":"\\\\"}', '{"id":9007199254740992}', '{"id":9007199254740993}'];
  const lines = [{ name: '测试}', data: [{ note: 'a"b,[]' }] }, { x: '😀', y: false }, { y: false, x: '😀' }].map(v => JSON.stringify(v));
  const plain = '新客\r\n  \r\n老客\r\n  新客 \r\n';
  for (const [extension, source] of [
    ['csv', csv], ['tsv', csv.replaceAll(',', '\t')], ['json', '[' + json.join(',\r\n') + ']'],
    ['json', '[\n' + lines.join(',\n') + ']  '], ['jsonl',lines.join('\r\n')], ['ndjson', lines.join('\n')],
    ['txt', plain], ['md', plain.trimEnd()], ['log', '金额\n👩🏻‍🏫\r'], ['txt', '\n '], ['csv', ''], ['json', '[]'],
  ]) {
    for (const measure of [true, false]) {
      const rows = [], texts = [], progress = [];
      const { quality, bytes } = await scan(source, extension, {
        measure, onRow: (row, header) => rows.push({ row, header }), onText: text => texts.push(text),
        onProgress: n => progress.push(n),
      }, 1);
      const expected = inspectQuality(source, extension, measure);
      if (!measure && source.trim() && ['txt', 'md', 'log'].includes(extension)) {
        expected.count = inspectQuality(source, extension).count;
        expected.unit = '行';
      }
      assert.deepEqual(quality, expected, extension);
      assert.equal(bytes, utf8.encode(source).length);
      assert.equal(progress.at(-1) ?? 0, bytes);
      if (['txt','md','log'].includes(extension)) assert.equal(texts.join(''), source);
      else {
        assert.equal(rows.length, quality.count);
        if (rows.length) assert.deepEqual(rows[0].header, ['csv', 'tsv'].includes(extension) ? quality.fields : null);
      }
    }
  }
});

test('截取前缀只计完整记录，丢弃尾部半个 UTF-8 码点、未闭合的引号与对象', async () => {
  for (const [extension, source] of [
    ['csv','门店,销售额\n北京,10\n上海,"敏感\n13012345678'],
    ['json','[{"门店":"北京"}, {"门店":"上海"'], ['jsonl','{"店":"北京"}\r\n{"店":'],
    ['txt','北京\r\n上海'], ['txt','北京\r'],
  ]) {
    const { quality, risk } = await scan(source, extension, { partial: true });
    assert.equal(quality.count, 1, extension);
    assert.equal(risk, false);
  }
  const cut = utf8.encode('北京\n杭州').slice(0, -1);
  assert.equal((await scan(cut, 'txt', { partial: true })).quality.count, 1);
  await assert.rejects(scan(cut, 'txt'), /UTF-8/);
});

test('顶层 JSON 单对象按一条统计，跨块嵌套、空值和转义正确，截断和尾随数据不通过', async () => {
  const row = { schema: 'experience-asset-pack/0.1', 轨迹: [{ note: '私密字段}]"😀' }], value: null };
  const source = ' \n' + JSON.stringify(row, null, 2) + '\r\n';
  const rows = [];
  const { quality } = await scan(source, 'json', { onRow: item => rows.push(item) }, 1);
  assert.deepEqual(rows, [row]);
  assert.deepEqual(quality, inspectQuality(source, 'json'));
  assert.equal(quality.count, 1);
  assert.equal(quality.metrics[0].value, '66.7%');
  assert.doesNotMatch(JSON.stringify(quality), /私密字段/);
  const cut = source.trimEnd().slice(0, -1);
  assert.equal((await scan(cut, 'json', { partial: true })).quality.count, 0);
  for (const raw of [cut, source + '{}', source + ']', '{"私密字段":}', 'null', '123']) {
    await assert.rejects(scan(raw, 'json'), e => /JSON/.test(e.message) && !/私密字段/.test(e.message));
    assert.deepEqual(inspectQuality(raw, 'json').metrics, []);
  }
});

test('真实遍历超过 2 MiB 的全部内容，末尾敏感值、短行及远距离重复仍计入', async () => {
  const middle = '甲'.repeat(3000);
  const source = '城市,销量\r\n杭州,20\n' + (middle + ',3\n').repeat(300) + '杭州,20\n13812345678';
  assert.ok(utf8.encode(source).length > 2 * 1024 ** 2);
  const result = await scan(source, 'csv', {}, 32771);
  assert.deepEqual(result.quality, inspectQuality(source, 'csv'));
  assert.equal(result.risk, true);
  assert.match(result.quality.metrics.at(-1).detail, /300\/303/);
  assert.equal((await scan('手机号,城市\n,北京', 'csv')).risk, true);
});

test('文本按序等待回调，超过单记录边界的超长行不拆成多行统计', async () => {
  const source = '起点\r\n' + '长行 '.repeat(6000) + '\n' + 'a'.repeat(9 * 1024 ** 2) + '保留末尾\n终点';
  const texts = [], flags = [];
  let active = false;
  const { quality } = await scan(source, 'log', {
    async onText(text, { continued }) {
      assert.ok(!active && text.isWellFormed());
      active = true;
      await Promise.resolve();
      texts.push(text);
      flags.push(continued);
      active = false;
    },
  }, 65536);
  assert.equal(quality.count, 4);
  assert.equal(texts.join(''), source);
  assert.ok(flags.includes(true));
  assert.equal(flags.at(-1), false);
});

test('高基数改用有界查重，标注估算，记录数保持精确', async () => {
  const records = Array.from({ length: 150000 }, (_, i) => i + '\n').join('');
  const { quality } = await scan(records + records, 'txt', {}, 65536);
  assert.equal(quality.count, 300000);
  assert.match(quality.metrics.at(-1).value, /^约 (49|50)\./);
  assert.match(quality.metrics.at(-1).detail, /估算/);
});

test('不把格式异常、网络错误或主动取消认作完整结果', async () => {
  for (const [extension, raw] of [
    ['json','[{}'], ['json','[{},]'], ['json', '[{}{}]'], ['json','[{}] []'], ['json','[{"私密字段": }]'],
    ['jsonl','{"a":1}\n私密字段'], ['csv','a,b\n"私密字段'], ['txt','A\0'],
  ]) await assert.rejects(scan(raw, extension), e => !/私密字段/.test(e.message));
  const disconnect = new Error('中断');
  const broken = new ReadableStream({ start(c) { c.error(disconnect); } });
  await assert.rejects(scanContent({ stream: broken, extension: 'csv' }), e => e === disconnect);
  const stop = new AbortController();
  let cancelled = false;
  const stream = new ReadableStream({ cancel() { cancelled = true; } });
  const result = scanContent({ stream, extension: 'csv', signal: stop.signal });
  stop.abort();
  await assert.rejects(result, { name: 'AbortError' });
  assert.ok(cancelled && !stream.locked);
});
