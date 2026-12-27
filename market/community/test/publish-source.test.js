import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtures } from '../demo/fixtures.js';
import { dialog } from '../src/dialogs.js';
import { datasetMembers } from '../src/dataset-members.js';
import { fingerprintOf, MAX_FILE_BYTES } from '../src/fingerprint.js';
import { prepareSource } from '../src/publish-source.js';

const fresh = () => ({ did:'S', assets:[], trades:[], canSaveAsset:true });
const local = (...files) => ({ kind:'local', files });
const file = (name = 'visits.csv') => new File(['day,visits\n1,10'], name);
const folder = (...paths) => ({ kind:'local', folder:true,
  files:paths.map(path => Object.assign(file(path.split('/').at(-1)), { webkitRelativePath:path })) });
const link = url => ({ kind:'link', url });

test('新挂单只允许两种来源，旧资产和私密字段不带入表单', () => {
  const state = { ...fixtures(), ...fresh() };
  state.assets.push({ owner:state.did, fingerprint:'private-asset', title:'private-title' });
  const html = dialog(state, 'list');
  assert.deepEqual([...html.matchAll(/data-source="(\w+)"/g)].map(match => match[1]), ['local','link']);
  assert.doesNotMatch(html, /private-asset|private-title|评估|<select name="fingerprint"/);
  assert.match(html, /<button class="primary" disabled>确认发布/);
  const controls = html.match(/<input [^>]*data-source-(?:file|folder|url)[^>]*>/g);
  assert.equal(controls.length, 3);
  for (const control of controls) assert.doesNotMatch(control, / name=/);
  assert.match(html, /data-source-folder webkitdirectory/);
});

test('单文件原样保留，同指纹只关联本人资产，不能登记新资产时仍可复用', async () => {
  const state = fresh(), data = file(), input = local(data);
  const fingerprint = await fingerprintOf(data);
  state.assets.push({ owner:'B', fingerprint });
  const draft = await prepareSource(state, input);
  assert.equal(draft.file, data);
  assert.deepEqual(draft.asset, { fingerprint });
  assert.equal(draft.existing, false);
  state.canSaveAsset = false;
  await assert.rejects(prepareSource(state, input), /不支持保存/);
  state.assets.push({ owner:state.did, fingerprint });
  const existing = await prepareSource(state, input);
  assert.equal(existing.asset, state.assets[1]);
  assert.equal(existing.existing, true);
});

test('单项文件夹和多个文件均打包，保留子目录，去掉顶层本机目录，重新选择 ZIP 指纹不变', async () => {
  const cases = [
    [folder('secret/data/a.txt'), ['data/a.txt']],
    [folder('secret/c.txt','secret/data/a.txt'), ['c.txt','data/a.txt']],
    [local(file('b.csv'), file('a.csv')), ['a.csv','b.csv']],
  ];
  for (const [input, expected] of cases) {
    const draft = await prepareSource(fresh(), input);
    assert.match(draft.asset.fingerprint, /^dataset-v1:[0-9a-f]{64}$/);
    const members = [];
    for await (const member of datasetMembers(draft.file)) members.push(member.name);
    assert.deepEqual(members, expected);
    assert.equal((await prepareSource(fresh(), local(draft.file))).asset.fingerprint, draft.asset.fingerprint);
  }
});

test('无效来源、空文件、超限、重复路径和危险路径不能提交', async () => {
  const invalid = [
    [{ kind:'stream' }, /请选择/], [local(), /非空/],
    [local(new File([], 'empty.txt')), /文件为空/],
    [local({ size:MAX_FILE_BYTES + 1 }), /2 GiB/],
    [folder('root/../a.txt'), /不安全/],
    [local(file('a.csv'), file('A.csv')), /重复路径/],
  ];
  for (const [input, message] of invalid) await assert.rejects(prepareSource(fresh(), input), message);
});

test('链接只检查公开 HTTPS 地址格式，保留完整参数与片段，不访问原站', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('不应访问链接'));
  const url = 'https://share.example.org/hidden?k=123#section';
  const draft = await prepareSource(fresh(), link(url));
  assert.equal(await draft.file.text(), url);
  assert.match(draft.asset.fingerprint, /^link-v1:[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(draft.asset).includes('hidden'));
  for (const invalid of ['http://example.org', 'https://localhost/', 'https://127.0.0.1',
    'https://a:b@example.org', 'https://example.org/' + 'a'.repeat(2048)]) {
    await assert.rejects(prepareSource(fresh(), link(invalid)), /HTTPS/);
  }
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('同一文件曾作为流快照购买以及同一链接已经购入，均必须具备转售许可', async () => {
  const data = file();
  const url = 'https://share.example.org/data';
  for (const [input, delivery, fingerprint] of [
    [local(data), 'key', await fingerprintOf(data, 'stream-v1')],
    [link(url), 'link', (await prepareSource(fresh(), link(url))).asset.fingerprint],
  ]) {
    const state = fresh();
    const trade = { id:'T', amount:'10', seller:'B', buyer:state.did, delivery, fingerprint,
      license:'use', status:'confirmed', txId:'tx', height:1, index:0, delivered:true };
    state.trades.push(trade);
    const blocked = await prepareSource(state, input);
    assert.equal(blocked.blocked, true);
    assert.match(blocked.html, /未获转售许可/);
    trade.license = 'resell';
    assert.equal((await prepareSource(state, input)).blocked, false);
  }
});

test('取消已过期的来源后无法获得可提交的草稿', async () => {
  const signal = AbortSignal.abort();
  for (const input of [local(file()), folder('secret/file.csv'), link('https://example.org/data')]) {
    await assert.rejects(prepareSource(fresh(), input, signal), { name:'AbortError' });
  }
});
