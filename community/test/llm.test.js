import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtures } from '../demo/fixtures.js';
import { catalog } from '../demo/catalog.js';
import { assess } from '../src/assessment.js';
import { setup, reportView } from '../src/assessment-view.js';
import { rankMarket } from '../src/llm.js';
import { createConnection } from '../src/connection.js';

const state = { ...fixtures(), did: 'did:demo:alex' };
const asset = { title: '门店销售数据', summary: '见 https://example.org/x?a=SECRET', fingerprint: 'sha256:' + 'a'.repeat(64) };
const source = { extension: 'csv', name: '私密文件.csv', text: '门店,销售额,手机号\n秘密店名,1688,13812345678\n商户,,' };
const terms = { price: '2000', mode: 'bundle', delivery: 'key', license: 'use' };
const llm = 'qwen-local';
const args = { asset, source, terms, llm, checks: new Set(['quality', 'value', 'match']), targetId: 'd1' };
const C1 = { fit: '符合', reason: '有销售额', gap: '核对完整月份' };
const output = { quality: '销售额有缺失', value: '可分析门店业绩' };
const run = (options, call, preview) => assess(state, { ...args, ...options }, assert.fail, preview, call);

test('生成式评估只取主动选择的维度、有限统计和公开文字，模型无权修改报价或交易条件', async () => {
  let shown = false;
  const result = await run({}, ({ model, messages, schema }) => {
    assert.ok(shown);
    assert.equal(model, llm);
    const input = messages[1].content;
    assert.match(input, /销售额有1个空值/);
    assert.doesNotMatch(input, /秘密店名|1688|手机号|138|did:|sha256|私密|SECRET|https|2000/);
    if (schema.required.includes('C1')) {
      assert.match(input, /华东便利店全年销售数据/);
      return { C1 };
    }
    assert.deepEqual(schema.required, ['value', 'quality']);
    assert.doesNotMatch(input, /华东便利店全年销售数据/);
    return output;
  }, first => { shown = true; assert.ok(first.quality.metrics.length); });
  assert.equal(result.advice.value, output.value);
  assert.match(result.advice.draft, /卖家自评/);
  assert.doesNotMatch(result.advice.draft, /核对完整月份/);
  assert.equal(result.matches[0].analysis.fit, '符合');
  assert.deepEqual(result.matches[0].issues, ['超出预算']);
  const html = reportView(result, { canPublish: true });
  assert.match(html, /交易条件不符/);
  assert.doesNotMatch(html, /发布后响应/);
  assert.equal(terms.price, '2000');
});

test('不选模型、只查来源或只查隐私均不启动生成。禁用 AI 时隐藏模型入口', async () => {
  const noAI = await run({ llm: '' }, assert.fail);
  assert.equal(noAI.advice, undefined);
  const origin = await run({ asset: { ...asset, fingerprint: catalog[0].fingerprints[0] }, catalog,
    checks: new Set(['provenance', 'safety']) }, assert.fail);
  assert.equal(origin.provenance.matches[0].exact, true);
  assert.equal(origin.safety, 'risk');
  assert.doesNotMatch(setup(state, null), /name="llm"|name="model"/);
  const selected = await run({ checks: new Set(['value']) }, ({ schema, messages }) => {
    assert.deepEqual(schema.required, ['value']);
    assert.doesNotMatch(JSON.stringify(messages), /全年销售数据/);
    return { value: '反映销量变化' };
  });
  assert.equal(selected.advice.value, '反映销量变化');
  assert.equal(selected.matches, undefined);
});

test('实测月份不足全年时拒绝模型的完全匹配判断，全年齐全或未指定年份时不预判', async () => {
  const csv = n => ({ extension: 'csv', text: '月份,销售额\n' +
    Array.from({length:n}, (_, i) => '2025-' + (i + 1) + ',20').join('\n') });
  const reply = ({ schema }) => schema.required.includes('C1') ? { C1 } : output;
  const missing = await run({ source: csv(2) }, reply);
  assert.match(missing.llmError, /匹配程度”字段格式不符/);
  assert.equal(missing.matches[0].analysis, undefined);
  const reasoned = reason => run({ source: csv(2) }, ({schema}) => schema.required.includes('C1')
    ? { C1: {...C1, fit: '部分符合', reason} } : output);
  const conflict = await reasoned('记录数覆盖2025年2个月，时间覆盖完整。');
  assert.match(conflict.llmError, /实测月份覆盖冲突/);
  assert.equal(conflict.matches[0].analysis, undefined);
  const valid = await reasoned('2025年只覆盖2个月，未完整覆盖全年。');
  assert.equal(valid.matches[0].analysis.fit, '部分符合');
  assert.equal((await run({ source: csv(12) }, reply)).matches[0].analysis.fit, '符合');
  assert.equal((await run({ source: csv(2), query: '需要月销售额' }, reply)).matches[0].analysis.fit, '符合');
});

test('同一合成样本的匹配超时、截断、字段错误与中止分别提示，保留资料和规则，不重发原件', async t => {
  const options = { source: {extension: 'csv', text:'门店,月份,品类,销售额,手机\n私密门店,2025-02,饮料,125,13812345678\n私密门店,2025-03,饮料,,'} };
  const base = await run({ ...options, llm:'' }, assert.fail);
  const c = createConnection({ endpoint:'http://127.0.0.1:18081', protocol:'schema', modelId:'qwen2.5-1.5b' });
  let mode, calls, stage;
  t.mock.method(AbortSignal, 'timeout', ms => {
    stage++;
    assert.equal(ms, 240000);
    return stage === 2 && mode === 'timeout' ? AbortSignal.abort(new DOMException('PRIVATE', 'TimeoutError')) : new AbortController().signal;
  });
  t.mock.method(globalThis, 'fetch', (_, req) => {
    calls++;
    if (calls === 2 && mode === 'abort') throw new DOMException('PRIVATE', 'AbortError');
    const content = calls === 1 ? JSON.stringify(output) : mode === 'length' ? 'PRIVATE' :
      JSON.stringify({ C1: { ...C1, fit:'部分符合', gap: false } });
    return Response.json({choices:[{ finish_reason:calls === 2 ? mode : 'stop', message:{content} }]});
  });
  for (const [caseName, expected] of [['timeout', /超时/], ['length', /截断/], ['stop', /待核实问题”字段格式不符/], ['abort', /中止/]]) {
    calls = stage = 0;
    mode = caseName;
    const result = await run(options, c.generate);
    assert.match(result.llmError, expected);
    assert.match(result.llmError, /需求匹配耗时 [\d.]+ 秒/);
    assert.doesNotMatch(result.llmError, /PRIVATE|私密门店|13812345678/);
    assert.deepEqual(result.matches, base.matches);
    assert.equal(result.advice.value, output.value);
    assert.equal(calls, caseName === 'timeout' ? 1 : 2);
  }
});

test('资料和需求单独计时，线上维持 120 秒上限，计时不写入卖家自评', async t => {
  const limits = [], progress = [];
  t.mock.method(AbortSignal, 'timeout', ms => { limits.push(ms); return new AbortController().signal; });
  const response = await run({progress:text => progress.push(text)}, ({schema}) =>
    schema.required.includes('C1') ? { C1 } : output);
  assert.deepEqual(limits, [120000, 120000]);
  assert.match(progress.join(' '), /正在进行资料解读.*正在进行需求匹配/);
  assert.match(reportView(response, {}), /资料解读 [\d.]+ 秒 · 需求匹配 [\d.]+ 秒/);
  assert.doesNotMatch(response.advice.draft, /秒|需求匹配/);
});

test('买家对照本人开放需求，挂单只使用公开描述，显式标注未核验的卖家口径', async () => {
  const buyer = { ...state, did: 'did:demo:lab' };
  const listing = buyer.listings[0];
  const result = await assess(buyer, { asset: listing, terms: listing, llm, checks: new Set(['match']) },
    assert.fail, null, ({ messages, schema }) => {
      assert.match(messages[1].content, /没有看到原始文件/);
      assert.match(messages[1].content, /下载使用/);
      assert.doesNotMatch(messages[1].content, /本机概况|did:demo/);
      return Object.fromEntries(schema.required.map(k => [k, C1]));
    });
  assert.ok(result.matches.some(m => m.id === 'd1'));
  assert.equal(result.advice.draft, undefined);
  assert.ok(result.matches.every(m => buyer.demands.find(d => d.id === m.id).buyer === buyer.did));
});

test('格式不合法、越权字段、异常与取消不影响基础结果，外部标记只显示为文字', async () => {
  const base = await run({ llm: '' }, assert.fail);
  for (const fn of [() => null, () => ({ ...output, price: '0' }), () => ({ ...output, value: '缺失' }), () => ({ ...output, C1: { ...C1, fit: '原创' } }),
    () => ({ ...output, value: 'x'.repeat(250) }), () => { throw new Error('模型异常'); }]) {
    const { llmError, ...report } = await run({}, fn);
    assert.match(llmError, /大模型/);
    assert.deepEqual(report, base);
  }
  const stopped = AbortSignal.abort();
  assert.deepEqual(await run({ signal: stopped }, assert.fail), base);
  const conflict = await run({}, ({ schema }) => schema.required.includes('C1')
    ? { C1: { ...C1, reason: '没有门店和销售额字段' } } : output);
  assert.match(conflict.llmError, /与实测字段冲突/);
  assert.equal(conflict.matches[0].analysis, undefined);
  assert.equal(conflict.advice.value, output.value);
  const report = await run({}, ({schema}) => schema.required.includes('C1') ? { C1 } : ({ ...output, value: '<img src=x onerror=alert(1)>' }));
  assert.doesNotMatch(reportView(report, {}), /<img/);
});

test('广场先执行金额条件，只评估至多五项。候选 ID 由本地绑定，低排序的关键词结果仍保留', async () => {
  const items = Array.from({ length: 8 }, (_, i) => ({ id: 'id-' + i, title: '便利店' + i, price: String(i + 1) }));
  const ranked = await rankMarket(items, '便利店 预算 7 聪', null, 'plaza', llm, null, ({ schema, messages }) => {
    assert.equal(schema.required.length, 5);
    assert.doesNotMatch(messages[1].content, /id-|便利店7/);
    return Object.fromEntries(schema.required.map((k, i) => [k, { ...C1, fit: i === 2 ? '符合' : '待核实' }]));
  });
  assert.deepEqual(ranked.ids, ['id-2', 'id-0', 'id-1', 'id-3', 'id-4', 'id-5', 'id-6']);
  assert.equal(ranked.explanations.get('id-2').fit, '符合');
  assert.deepEqual((await rankMarket(items, '预算2聪', null, 'plaza', llm, null, assert.fail)).ids, ['id-0','id-1']);
  const zero = await rankMarket(items, '零售 预算2聪', null, 'plaza', llm, null,
    () => ({ C1: { ...C1, gap: '无' }, C2: { ...C1, fit: '不符合' } }));
  assert.deepEqual(zero.ids, ['id-0']);
  assert.equal(zero.explanations.get('id-0').gap, '');
  assert.equal(zero.reviewed, 2);
});
