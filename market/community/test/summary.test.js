import assert from 'node:assert/strict';
import test from 'node:test';
import { summarize } from '../src/summary.js';

test('基础摘要不需要模型，去掉敏感句和重复句后按原序取前三句', async () => {
  const text = '华东门店。电话 13812345678。华东门店。邮箱 user@example.org。按月统计。销售额增长 3.5%。'
    + Array.from({ length: 70 }, (_, i) => '第' + i + '条。').join('');
  assert.equal(await summarize({ text }), '华东门店。 按月统计。 销售额增长 3.5%。');
  const a = '甲'.repeat(89) + '。', b = '乙'.repeat(88) + '。';
  assert.equal(await summarize({ text: a + b + '尾句。' }), a + ' ' + b);
  assert.equal(await summarize({ text: a + '乙' + b }), a);
  await assert.rejects(summarize({ text: '邮箱 user@example.org。' }), /文字/);
});

test('浏览器缺少 Intl.Segmenter 时基础分句仍可使用', async () => {
  const original = Intl.Segmenter;
  try {
    Intl.Segmenter = undefined;
    const basic = await import('../src/summary.js?noSegmenter');
    assert.equal(await basic.summarize({ text: 'Sales rose 3.5%. 手机 13812345678。门店。按月汇总！尾句。' }),
      'Sales rose 3.5%. 门店。 按月汇总！');
  } finally {
    Intl.Segmenter = original;
  }
});

test('按语义选句，合并近义与重复句，结果保留原文顺序和数字', async () => {
  const text = '覆盖全国门店。销量提升 3.5%。覆盖国内各门店。按月统计。按月统计。';
  const result = await summarize({ title: '销售', tags: ['月报'], text }, async inputs => {
    assert.deepEqual(inputs, ['覆盖全国门店。', '销量提升 3.5%。', '覆盖国内各门店。', '按月统计。', '销售 月报']);
    return [[0, 1], [1, 0], [0, 1], [0.6, 0.8], [1, 0]].map(v => Float32Array.from(v));
  });
  assert.equal(result, '覆盖全国门店。 销量提升 3.5%。 按月统计。');
});

test('标题与标签相关性影响取舍，英文句子和多段文字均可提取', async () => {
  const text = 'Sales data. Monthly totals.\n华东门店。广州仓库。';
  const basis = Array.from({ length: 4 }, (_, i) => Array.from({ length: 4 }, (_, j) => Number(i === j)));
  assert.equal(await summarize({ text }, () => basis), 'Sales data. Monthly totals. 华东门店。');
  assert.equal(await summarize({ text, title: '库存' }, () => [...basis, basis[3]]),
    'Sales data. Monthly totals. 广州仓库。');
});

test('在字数预算内，MMR 让覆盖不同信息的候选超过相关性略高的相似句', async () => {
  const [a, b, c] = ['甲', '乙', '丙'].map(x => x.repeat(75) + '。');
  const result = await summarize({ title: '主题', text: a + b + c }, () => [
    [1, 0], [0.92, Math.sqrt(1 - 0.92 ** 2)], [0.90, -Math.sqrt(1 - 0.90 ** 2)],
    [Math.sqrt(1 - 0.02 ** 2), -0.02],
  ]);
  assert.equal(result, a + ' ' + c);
});

test('短文仍调用模型，敏感信息不进模型和结果，忽略未授权字段', async () => {
  let calls = 0;
  const source = {
    title: '客服记录 138-1234-7890', tags: ['user@example.org'], fingerprint: 'PRIVATE-ID',
    privateKey: 'PRIVATE-KEY',
    text: '已清洗 80 条记录。\n13812347890\nuser@example.org\nAPI_KEY: secret123\n-----BEGIN PRIVATE KEY-----\nPRIVATE\n-----END PRIVATE KEY-----',
  };
  const result = await summarize(source, inputs => {
    calls++;
    assert.doesNotMatch(inputs.join(' '), /PRIVATE|138|example|secret/);
    return inputs.map(() => [1, 0]);
  });
  assert.equal(calls, 1);
  assert.equal(result, '已清洗 80 条记录。');
});

test('长文全部候选分批计算，长句和总字数有界', async () => {
  const text = '数据💡'.repeat(300) + '。' + Array.from({ length: 70 }, (_, i) => '第' + i + '部分。').join('');
  const all = [];
  const result = await summarize({ text }, inputs => {
    assert.ok(inputs.length <= 32);
    all.push(...inputs);
    assert.ok(inputs.every(s => [...s].length <= 120 && s.isWellFormed()));
    return inputs.map((_, i) => [Math.cos(i), Math.sin(i)]);
  });
  assert.deepEqual(all.slice(-70), Array.from({ length:70 }, (_, i) => '第' + i + '部分。'));
  assert.ok(result.length && [...result].length <= 180);
});

test('无有效内容或模型异常时不输出伪摘要', async () => {
  for (const text of ['', '  。！？', '13812347890', 'x'.repeat(12001), null]) {
    await assert.rejects(summarize({ text }, () => assert.fail()), /说明|文字/);
  }
  for (const vectors of [[], [[0, 0]], [[NaN, 1]], null]) {
    await assert.rejects(summarize({ text: '销售明细。' }, () => vectors), /向量无效/);
  }
  await assert.rejects(summarize({ text: '销售明细。' }, async () => { throw new Error('离线'); }), /离线/);
});
