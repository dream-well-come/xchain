import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtures } from '../demo/fixtures.js';
import { assess } from '../src/assessment.js';
import { reportView } from '../src/assessment-view.js';

const state = { ...fixtures(), did: 'did:demo:alex' };
const asset = { title: '2025 华东便利店销售明细', fingerprint: 'private', tags: ['零售'] };
const terms = { mode: 'bundle', delivery: 'key', license: 'use', price: '1500' };
const source = { extension: 'csv', text: '门店,销售额,品类,手机号\n某分店,10,图书,13812345678\n某分店,10,图书,13812345678' };
const model = 'bge-small-zh-v1.5';
const run = (checks, extra, encode, preview) => assess(state,
  { asset, terms, source, checks: new Set(checks), ...extra }, encode, preview);

test('评估全关、独立勾选，不需要任何模型或远程状态', async () => {
  assert.deepEqual(await assess(null, { checks: new Set(), model }, assert.fail), {});
  assert.deepEqual(await run(['safety'], { model }, assert.fail), { safety: 'risk' });
  for (const key of ['tags', 'quality', 'summary', 'value', 'match']) {
    assert.deepEqual(Object.keys(await run([key], {}, assert.fail)), key === 'match' ? ['matches']
      : key === 'value' ? ['value', 'references'] : [key]);
  }
});

test('同类市场参考与相关需求一致，排除仅正文重合的记录，报告不带表格行', async () => {
  const report = await run(['quality', 'match', 'safety', 'value', 'summary', 'tags']);
  assert.equal(report.quality.metrics.at(-1).value, '50.0%');
  assert.equal(report.safety, 'risk');
  assert.equal(report.value.sales.median, '1240');
  assert.equal(report.value.sales.count, 2);
  assert.equal(report.value.asks.count, 1);
  assert.equal(report.value.budgets.count, 1);
  assert.equal(report.value.budgets.median, '1500');
  assert.deepEqual(report.matches.map(r => r.id), ['d1']);
  assert.deepEqual(report.matches[0].issues, []);
  assert.ok(report.tags.includes('华东'));
  assert.equal(report.summary, '包含字段 门店、销售额、品类。');
  assert.doesNotMatch(JSON.stringify(report), /13812345678|手机号|某分店/);
});

test('指定目标即使不合条件也展示差异，手写需求沿用广场预算规则，过期需求不再展示', async () => {
  const target = await run(['match'], { targetId: 'd2' });
  assert.deepEqual(target.matches[0].issues, ['交付方式不符', '超出预算']);
  const manual = query => run(['match'], { query });
  assert.deepEqual((await manual('华东便利店 预算不超过 1500 聪')).matches[0].issues, []);
  assert.deepEqual((await manual('预算 0.00001499 测试币')).matches[0].issues, ['不符合价格条件']);
  assert.deepEqual((await manual('火星地表岩石')).matches[0].hits, []);
  const s = { ...state, demands: [{ ...state.demands[0], expiresAt: 1 }] };
  const expired = await assess(s, { terms, asset, targetId: 'd1', checks: new Set(['match']) });
  assert.deepEqual(expired.matches, []);
});

test('无原文、说明空白、格式异常时不凭空打分或编造价格', async () => {
  const r = await run(['quality', 'safety', 'value', 'match', 'summary'], { source: {}, asset: { title: '' }, model }, assert.fail);
  assert.deepEqual(r.quality.metrics, []);
  assert.equal(r.safety, 'unavailable');
  assert.equal(r.value.sales.count, 0);
  assert.deepEqual(r.matches, []);
  assert.equal(r.summary, '');
  const bad = await run(['quality', 'summary'], { source: { text: '[{"x":"私密内容"', extension: 'json' } });
  assert.match(bad.quality.note, /格式异常/);
  assert.equal(bad.summary, '');
});

test('可选模型串行增强说明一致性、主题、需求、标签和摘要，不接收指纹或单元格', async () => {
  let active = false, preview;
  const tasks = [];
  const report = await run(['match', 'quality', 'tags', 'summary', 'value'], { model }, async (name, texts, task) => {
    assert.ok(preview);
    assert.equal(active, false);
    active = true;
    assert.equal(name, model);
    assert.doesNotMatch(texts.join(), /某分店|13812345678|手机号|private|did:demo/);
    tasks.push(task);
    await Promise.resolve();
    active = false;
    return texts.map((t, i) => !i || /华东|销售额/.test(t) ? [1, 0] : [0, 1]);
  }, r => { preview = r; });
  assert.ok(tasks.includes('summary') && tasks.includes('search'));
  assert.equal(report.model, model);
  assert.equal(report.alignment, 1);
  assert.equal(report.matches[0].score, 1);
  assert.equal(report.value.sales.median, '1240');
  assert.deepEqual(report.tags, ['零售', '华东']);
  assert.equal(preview.model, undefined);
});

test('自动评估按当前启用的目标选择模型，已关闭的需求不干扰估值，自带服务无需向量', async () => {
  const e5 = 'multilingual-e5-small';
  const host = { ...state, vectorModels: [model, e5] };
  const evaluate = (key, extra, encode, generate) => assess(host, {
    asset, terms, source, checks: new Set([key]), model: 'auto', ...extra,
  }, encode, undefined, generate);
  const vectors = (_, texts) => texts.map(() => [1, 0]);
  const query = 'store sales by month';
  assert.equal((await evaluate('match', { query }, vectors)).model, e5);
  assert.equal((await evaluate('match', { query: '按月统计营业额' }, vectors)).model, model);
  assert.equal((await evaluate('value', { query }, vectors)).model, model);
  assert.equal((await evaluate('match', { query: '预算 800 聪' }, assert.fail)).matches[0].amountOnly, true);
  const report = await evaluate('value', { llm: 'user-llm', modelLabel: 'test-chat' }, assert.fail,
    () => ({ value: '可分析销售趋势' }));
  assert.equal(report.advice.modelLabel, 'test-chat');
  assert.equal(report.fallback, undefined);
});

test('推理失败与无效向量回退整份基础报告，模型卡住仍先拿到基础结果', async () => {
  for (const key of ['match', 'value', 'summary', 'tags', 'quality']) {
    const basic = await run([key]);
    assert.deepEqual(await run([key], { model }, () => []), { ...basic, fallback: true });
  }
  const gate = Promise.withResolvers(), first = Promise.withResolvers();
  const result = run(['match'], { model }, () => gate.promise, first.resolve);
  assert.equal((await first.promise).matches[0].id, 'd1');
  gate.reject(new Error('模型异常'));
  assert.equal((await result).fallback, true);
});

test('先脱敏再截断，草稿和 HTML 不泄露敏感片段，不执行外部标记', async () => {
  const text = '公开信息。' + ' '.repeat(11986) + 'redacted@example.org';
  const r = await run(['summary', 'safety', 'match'], { source: { extension: 'txt', text }, query: '<script>1</script>' });
  assert.equal(r.safety, 'risk');
  assert.equal(r.summary, '公开信息。');
  const html = reportView(r, {});
  assert.doesNotMatch(html, /<script>|redacted/);
  assert.match(html, /&lt;script&gt;/);
  const csv = await run(['summary', 'safety'], { source: { extension: 'csv', text: 'apiKey,privateKey,城市\nlocal,token,北京' } });
  assert.deepEqual(csv, { summary: '包含字段 城市。', safety: 'risk' });
});
