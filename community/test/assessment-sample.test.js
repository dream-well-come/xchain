import assert from 'node:assert/strict';
import test from 'node:test';
import { assess } from '../src/assessment.js';
import { reportView } from '../src/assessment-view.js';
import { memberLimit, assessmentSample } from '../src/assessment-sample.js';
import { datasetFile } from '../src/fingerprint.js';
import { AUTO_BYTES, openAssessment } from '../src/source.js';
import { scanContent } from '../src/scan.js';

const state = { did:'a', demands:[], listings:[] };
const basic = (source, options={}) => assess(state, {
  asset:{title:'评估', fingerprint:source.fingerprint}, source, checks:new Set(['quality','safety']), ...options,
});
const block = new Blob([('销售'.padEnd(4091,'X') + '\n').repeat(256)]);
const file = new File(Array(16).fill(block),'销售.txt');

test('非 AI 自动模式在 16 MiB 边界完整评估，超出时仅提供样本结论，可手动全量', async () => {
  assert.equal(file.size,AUTO_BYTES);
  const report = await basic({file,extension:'txt'});
  assert.equal(report.coverage.partial,false);
  assert.equal(report.quality.count,4096);
  const source = { file:new File([file,'x'],'超限.txt'),extension:'txt' };
  const sample = await basic(source);
  assert.equal(sample.coverage.windows,1);
  assert.ok(sample.coverage.bytes <= AUTO_BYTES && sample.coverage.partial);
  assert.equal(sample.safety,'sample');
  const html = reportView(sample,{canPublish:true});
  assert.match(html,/样本未命中/);
  assert.doesNotMatch(html,/将质量指标附入说明/);
  const all = await basic(source,{scope:'full'});
  assert.equal(all.coverage.partial,false);
  assert.equal(all.quality.count,4097);
  assert.equal(all.coverage.bytes,AUTO_BYTES+1);
});

test('跨区取完整行，保留多字节字符、表头和无换行的末条，含引号及 JSON 数组改用开头', async () => {
  const rows = Array.from({length:200},(_,i)=>'🌷城市'+i+',2');
  const csv = new Blob(['地区,销量\r\n',rows.join('\r\n')]);
  const pieces = await assessmentSample(csv,'csv',512);
  const text = await new Response(pieces.stream).text();
  const parts = text.split('\r\n');
  assert.equal(parts.shift(),'地区,销量');
  assert.ok(parts.every(line=>rows.includes(line)));
  assert.equal(parts.at(-1),rows.at(-1));
  assert.ok(parts.length < rows.length && parts.some(s=>/城市6\d,/.test(s)));
  for (const [extension,raw] of [['csv','a,b\n1,2\n3,"四\n五"\n'],['json','[{"a":2},{"b":3}]']]) {
    const sample = await assessmentSample(new Blob([raw]),extension,13);
    assert.ok(sample.partial && !sample.windows);
    assert.equal((await scanContent(sample)).quality.count,1);
  }
  await assert.rejects(assessmentSample(csv,'csv',128,AbortSignal.abort()),{name:'AbortError'});
});

test('多成员共享读取额度，小文件完整计入，末成员完整也不能覆盖整包的部分状态', async () => {
  assert.equal(memberLimit([9,2,100],16),7);
  assert.equal(memberLimit([8,8],16),Infinity);
  const zip = await datasetFile([new File(Array(10).fill(block),'a.txt'),
    new File(Array(10).fill(block),'b.txt'),new File(['13812345678'],'z.txt')]);
  const r = await basic({file:zip,fingerprint:'dataset-v1:'+'1'.repeat(64)});
  assert.equal(r.coverage.sampled,2);
  assert.equal(r.coverage.count,3);
  assert.ok(r.coverage.bytes<=AUTO_BYTES && r.coverage.partial);
  assert.equal(r.quality.members.at(-1).count,1);
  assert.equal(r.safety,'risk');
  assert.match(reportView(r,{}),/成员 1（抽样）/);
});

test('自动读取直链不受 2 MiB 预读约束，未知总长恰好到边界时确认 EOF', async t => {
  const url = 'https://data.example.com/a.txt';
  const get = t.mock.method(globalThis,'fetch', async () => new Response(file.stream()));
  const exact = await openAssessment('cloud',url,{auto:true});
  assert.equal(exact.partial,false);
  assert.equal(exact.size,AUTO_BYTES);
  assert.equal(get.mock.calls[0].arguments[1].headers.Range,'bytes=0-'+(AUTO_BYTES-1));
  const small = file.slice(0,3*1024**2);
  get.mock.mockImplementation(async () => new Response(small.stream(),{status:206,
    headers:{'content-range':'bytes 0-'+(small.size-1)+'/'+small.size}}));
  const r = await basic({remote:{kind:'cloud',url}});
  assert.equal(r.coverage.bytes,small.size);
  assert.equal(r.coverage.partial,false);
  get.mock.mockImplementation(async () => new Response('未结束的行',{status:206}));
  const missing = await basic({remote:{kind:'cloud',url}});
  assert.match(missing.quality.note,/没有完整记录/);
});

test('普通 CSV 和 TSV 快速路径处理末尾空列和空行，仍限制 65,536 列', async () => {
  for (const [extension,sep] of [['csv',','],['tsv','\t']]) {
    const scan = text=>scanContent({extension,stream:new Blob([text]).stream()});
    const {quality} = await scan(['A'+sep+'B','  ','一'+sep,sep,''].join('\r\n'));
    assert.equal(quality.count,2);
    assert.match(quality.metrics[0].detail,/1\/4/);
    await assert.rejects(scan(sep.repeat(65536)),/65,536/);
  }
});

test('自动选中向量模型后整表输入可用，即使向量故障也不退回抽样结果', async () => {
  const id = 'bge-small-zh-v1.5';
  const csv = new File(['产品\n',file,'末行\n'],'品类.csv');
  const report = await assess({...state, vectorModels:[id]},{
    source:{file:csv,extension:'csv'}, asset:{title:'产品'}, checks:new Set(['match','quality']),
    terms:{delivery:'key'}, model:'auto', query:'月度交易额',
  },()=>{ throw new Error('向量服务不可用'); });
  assert.equal(report.fallback,true);
  assert.equal(report.coverage.partial,false);
  assert.equal(report.coverage.bytes,csv.size);
  assert.equal(report.quality.count,4097);
});
