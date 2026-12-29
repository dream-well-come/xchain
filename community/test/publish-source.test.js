import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtures } from '../demo/fixtures.js';
import { dialog } from '../src/dialogs.js';
import { datasetMembers } from '../src/dataset-members.js';
import { fingerprintOf, MAX_FILE_BYTES } from '../src/fingerprint.js';
import { applyReview, prepareSource, reviewSource } from '../src/publish-source.js';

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
  assert.doesNotMatch(html, /private-asset|private-title|<select name="fingerprint"/);
  assert.match(html, /data-action="assess-data"/);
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

const guest = { ...fresh(), did:'visitor', chain:{ guest:true, identityStatus:'active' } };

test('访客登录后关联当前卖家的同指纹资产，保留原件、整包、地址和表单', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('本地复核不能发起网络请求'));
  for (const input of [local(file()), folder('root/file.csv'), link('https://example.org/data')]) {
    const draft = await prepareSource(guest, input);
    const state = fresh();
    const owned = { owner:state.did, fingerprint:draft.asset.fingerprint, level:'processed' };
    state.assets.push({ ...owned, owner:'someone' }, owned);
    const checked = await reviewSource(state, draft);
    assert.equal(draft.checkedDid, 'visitor');
    assert.equal(checked.checkedDid, state.did);
    assert.equal(checked.file, draft.file);
    assert.equal(checked.asset, owned);
    assert.ok(checked.existing && !checked.blocked);
    const fields = { '[data-source-level]':{ value:'raw' }, '.source-status':{ dataset:{ caption:'原件' } },
      '[data-rights]':{}, 'footer .primary':{ disabled:true } };
    const form = { title:'原草稿', publicPreview:{ sample:'预览' }, querySelector:key => fields[key] };
    applyReview(form, checked);
    assert.equal(form.title,'原草稿');
    assert.equal(form.publicPreview.sample,'预览');
    assert.equal(form.draft, checked);
    assert.deepEqual(fields['[data-source-level]'],{ value:'processed', disabled:true });
    assert.equal(fields['footer .primary'].disabled,false);
    assert.match(fields['.source-status'].textContent,/已关联/);
  }
});

test('访客草稿必须按真实买家的历史核对转售授权，包含同原件的其他指纹', async () => {
  for (const input of [local(file()), link('https://example.org/data')]) {
    const draft = await prepareSource(guest, input);
    assert.equal(draft.blocked, false);
    const state = fresh();
    const fingerprint = input.kind === 'link' ? draft.asset.fingerprint : await fingerprintOf(draft.file,'stream-v1');
    state.trades.push({ id:'T', amount:'10', seller:'B', buyer:state.did, fingerprint,
      delivery:input.kind === 'link' ? 'link' : 'key', license:'use', status:'confirmed',
      txId:'tx', height:1, index:0, delivered:true });
    const checked = await reviewSource(state,draft);
    const fields = { '[data-rights]':{}, 'footer .primary':{} };
    applyReview({ querySelector:key => fields[key] },checked);
    assert.equal(checked.blocked,true);
    assert.equal(fields['footer .primary'].disabled,true);
    assert.match(fields['[data-rights]'].innerHTML,/未获转售许可/);
    state.trades[0].license = 'resell';
    assert.equal((await reviewSource(state,draft)).blocked,false);
  }
});

test('MindPack 登录后保留一次性交接并更新本人身份，身份受限或资产等级冲突时阻断', async () => {
  const bundle = await prepareSource(guest, folder('root/file.csv'));
  const draft = { file:bundle.file, asset:{ ...bundle.asset, owner:'visitor', level:'processed' },
    terms:{ price:'100000' }, handoff:{ finish:() => assert.fail('未确认不能自动发布') } };
  const state = fresh();
  const checked = await reviewSource(state,draft);
  assert.equal(checked.file,draft.file);
  assert.equal(checked.handoff,draft.handoff);
  assert.equal(checked.asset.owner,state.did);
  assert.equal(checked.terms,draft.terms);
  assert.equal(draft.asset.owner,'visitor');
  await assert.rejects(reviewSource({ ...state, chain:{ identityStatus:'pending' } },draft),/身份/);
  state.assets.push({ ...draft.asset, owner:state.did, level:'raw' });
  await assert.rejects(reviewSource(state,draft),/等级/);
});
