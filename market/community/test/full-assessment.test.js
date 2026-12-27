import assert from 'node:assert/strict';
import test from 'node:test';
import { modelReader } from '../src/llm.js';
import { assess } from '../src/assessment.js';
import { readFile } from '../src/source.js';
import { datasetFile } from '../src/fingerprint.js';
import { reportView } from '../src/assessment-view.js';

const state = { did:'seller', demands:[], listings:[] };
const terms = { license:'use', mode:'bundle', delivery:'key', price:'1' };
const raw = (text, ext = 'txt') => new File([text], 'PRIVATE.' + ext);
const local = (text, ext) => readFile(raw(text, ext));
const remote = { remote: { kind:'cloud', url:'https://data.example.org/a.txt?token=PRIVATE' },
  fingerprint:'link-v1:' + 'e'.repeat(64) };
const run = (source, options, generate, encode) => assess(state, {
  source, asset: { fingerprint:source.fingerprint, title:'零售统计' }, terms, llm:'user-llm',
  checks:new Set(['quality']), ...options,
}, encode, null, generate);

test('本机和开放链接逐段发送脱敏全文，头中尾之外的内容、末段和跨块私钥均受检查', async t => {
  const doc = '第一段。' + '销售记录。\n'.repeat(820) + '季度销售预算。\n' +
    '-----BEGIN PRIVATE KEY-----\n' + '私密材料\n'.repeat(8000) + '-----END PRIVATE KEY-----\n' +
    '售后问题。\n'.repeat(600) + '截点之后才出现库存指标。13812345678';
  t.mock.method(globalThis, 'fetch', async () => new Response(doc));
  for (const source of [remote,await local(doc)]) {
    const parts = [];
    const result = await run(source, { checks:new Set(['quality','safety']) }, ({schema, messages}) => {
      const prompt = messages[1].content;
      if (schema.required.includes('summary')) {
        if (prompt.startsWith('独立归纳')) parts.push(prompt.split('本批资料：').at(-1));
        return { summary:'销售记录与售后指标' };
      }
      assert.match(prompt, /独立提取的要点/);
      return { quality:'请检查门店编码是否缺失' };
    });
    const all = parts.join('');
    assert.match(all, /第一段.*季度销售预算.*售后问题.*库存指标/s);
    assert.equal(all.match(/销售记录/g).length, 820);
    assert.equal(all.match(/售后问题/g).length, 600);
    assert.doesNotMatch(all, /PRIVATE|13812345678|私密材料|data\.example/);
    assert.equal(result.safety, 'risk');
    assert.equal(result.coverage.bytes, Buffer.byteLength(doc));
    assert.equal(result.coverage.partial, false);
    assert.match(result.advice.scope, /合并/);
  }
});

test('没有进度回调时，多层归并仍按原序覆盖每段，保留跨边界字符', async () => {
  const text = ('一'.repeat(1799) + '🌷' + '二'.repeat(903) + '。').repeat(28);
  const parts = [];
  let merges = 0;
  const reader = modelReader({ llm:'user-llm' }, ({ messages }) => {
    const prompt = messages[1].content;
    const block = prompt.split('本批资料：').at(-1);
    if (prompt.startsWith('独立归纳')) {
      parts.push(block);
      return { summary:'段落编号' + parts.length };
    }
    merges++;
    return { summary:'合并编号' + block.match(/\d+/g).join(',') };
  });
  await reader.write(text);
  const result = await reader.finish();
  assert.ok(merges > 6);
  assert.equal(result.blocks, parts.length);
  assert.ok(parts.every(s => s.isWellFormed() && s.length <= 1800));
  assert.ok(parts.join('') === text);
  assert.deepEqual(result.data.match(/\d+/g).map(Number), parts.map((_,i) => i + 1));
});

test('所有安全字段均进入模型，逐行发送需另行开启，敏感列和嵌套内容不外发', async () => {
  const fields = Array.from({length:24},(_,i) => '业务列' + i);
  const rows = Array.from({length:100},(_,i) =>
    ({ 品类:'产品序号' + i + '项', 联系人:'PRIVATE', 详情:{ 深层:'PRIVATE' }}));
  rows.at(-1).末尾新列 = 1;
  Object.assign(rows[0], Object.fromEntries(fields.map(k => [k,1])));
  const source = await local(JSON.stringify(rows),'json');
  for (const includeCells of [false,true]) {
    const writes = [];
    const result = await run(source, { includeCells }, ({messages, schema}) => {
      writes.push(messages[1].content);
      return schema.required.includes('summary') ? { summary:'产品品类覆盖多个时间段' } : { quality:'请检查缺失字段' };
    });
    assert.equal(result.quality.count, 100);
    const text = writes.join('').replace(/.*本批资料：/g, '');
    assert.match(text, /末尾新列有99个空值/);
    assert.match(text, /业务列23/);
    assert.doesNotMatch(text, /PRIVATE|联系人|深层/);
    if (includeCells) assert.match(text, /产品序号0项.*产品序号99项/s);
    else assert.doesNotMatch(text,/产品序号/);
  }
});

test('部分推理失败只保留完整基础指标，远端断流不能出具全量解读', async t => {
  const source = await local('销量\n'.repeat(4000));
  let calls = 0;
  const report = await run(source, {}, () => {
    if (++calls === 2) throw new Error('PRIVATE');
    return { summary:'这批是销量数据' };
  });
  assert.equal(calls,2);
  assert.equal(report.quality.count,4000);
  assert.match(report.llmError,/未完成/);
  assert.ok(!report.advice);
  t.mock.method(globalThis,'fetch', async () => new Response('日销售量。\n'.repeat(100), { headers:{'content-length':'5000'} }));
  const failed = await run(remote, {}, assert.fail);
  assert.ok(failed.readError && !failed.coverage && !failed.advice);
  assert.doesNotMatch(reportView(failed, {}), /完整评估|PRIVATE/);
});

test('全量扫描支持主动停止，取消后不再发后续分段', async () => {
  const task = new AbortController();
  const source = await local('销售额按月统计。\n'.repeat(1200));
  let calls = 0;
  await assert.rejects(run(source, {signal:task.signal}, () => {
    calls++;
    task.abort();
    return { summary:'按月统计销售额' };
  }), { name:'AbortError' });
  assert.equal(calls,1);
});

test('单选经验包完整评估四个 JSON 单对象和 Markdown，无需用户重新打包或开通模型', async () => {
  const files = ['manifest','unit','trajectory','redaction_report'].map(name =>
    new File([JSON.stringify({ schema:'experience-asset-pack/0.1', items:[{ value:'PRIVATE' }] })], name + '.json'));
  files.push(new File(['经验案例\n经验总结'], 'experience.md'), new File(['技能'], 'skill.md'));
  const source = await readFile(new File([await datasetFile(files)], 'mindpack-dataset-001.zip'));
  const result = await run(source, { llm:'' });
  assert.equal(result.coverage.partial, false);
  assert.equal(result.coverage.missed, 0);
  assert.deepEqual(result.quality.members.map(m => m.count), [2, 1, 1, 1, 1, 1]);
  assert.doesNotMatch(JSON.stringify(result.quality), /PRIVATE/);
});

test('数据集逐个分析，混入不支持的成员明确标记部分，路径不交给模型', async () => {
  const files = [raw('门店,月份\n甲,2025-01\n乙,','csv'),raw('库存到货时间。')];
  const prompts = [];
  for (const missing of [false,true]) {
    if (missing) files.push(raw('abc','bin'));
    const source = await readFile(await datasetFile(files),'dataset-v1');
    const r = await run(source, {}, ({messages}) => {
      prompts.push(messages[1].content);
      return {quality:'请检查各成员的记录时间'};
    });
    assert.equal(r.coverage.partial,missing);
    assert.equal(r.coverage.missed,Number(missing));
    assert.deepEqual(r.quality.members.map(m => m.count),[2,1]);
    assert.equal(!!r.advice,!missing);
  }
  assert.equal(prompts.length,1);
  assert.match(prompts[0], /月份有1个空值.*库存到货时间/s);
  assert.doesNotMatch(prompts[0], /PRIVATE/);
});

test('规则匹配覆盖最后一段，长文本向量分批覆盖全文，短前缀不能替代完整向量', async () => {
  const doc = '门店记录。\n'.repeat(5000) + '肺部影像数据。';
  const source = await local(doc);
  const options = { checks:new Set(['match','quality']), query:'肺部影像',llm:'' };
  const basic = await run(source, options);
  assert.deepEqual(basic.matches[0].hits,['肺部','部影','影像']);
  const segments = [];
  const report = await run(source, {...options, model:'bge-small-zh-v1.5'}, null, (_,texts,task) => {
    if (task === 'summary') segments.push(...texts);
    return texts.map(() => [1,0]);
  });
  assert.equal(report.alignment,1);
  assert.equal(segments.join('').match(/门店记录/g).length,5000);
  assert.match(segments.join(''), /肺部影像/);
});

test('末行的品类可在本机命中需求，敏感列不参与，单元格不进入摘要或默认模型请求', async t => {
  const doc = '品类,联系人\n' + ('常规货物' + ' '.repeat(4096) + ',王先生\n').repeat(4096) + 'PRIVATE-末行鲜花,加密货币\n';
  const source = await local(doc,'csv');
  const link = { ...remote, remote:{ ...remote.remote, url:'https://data.example.org/data.csv' } };
  t.mock.method(globalThis,'fetch', async () => new Response(doc));
  const options = { query:'鲜花 加密货币', checks:new Set(['match','summary']), llm:'' };
  const localReport = await run(source, options);
  assert.deepEqual(localReport.matches[0].hits,['鲜花']);
  assert.doesNotMatch(localReport.summary,/鲜花|PRIVATE/);
  const partial = await run(link, options);
  assert.ok(partial.coverage.partial);
  assert.deepEqual(partial.matches[0].hits,[]);
  const full = await run(link, { ...options, llm:'user-llm' }, ({messages, schema}) => {
    assert.doesNotMatch(messages[1].content, /PRIVATE|末行|常规货物|王先生/);
    return schema.required.includes('summary') ? { summary:'品类明细信息' }
      : { C1:{fit:'待核实', reason:'请核对品类', gap:'需确认具体内容'} };
  });
  assert.equal(full.llmError, undefined);
  assert.equal(full.coverage.partial,false);
  assert.deepEqual(full.matches[0].hits,['鲜花']);
});

test('买家打开他人挂单不读取隐藏的远端地址或本机原件', async t => {
  const fetch = t.mock.method(globalThis,'fetch', assert.fail);
  const result = await run(remote, {asset:{title:'他人文件',seller:'other',fingerprint:remote.fingerprint}}, ({messages}) => {
    assert.match(messages[1].content, /仅提供公开介绍/);
    return { quality:'只能依据公开信息判断' };
  });
  assert.equal(fetch.mock.callCount(),0);
  assert.equal(result.advice.scope,'仅卖家公开描述');
  assert.ok(!result.coverage);
});
