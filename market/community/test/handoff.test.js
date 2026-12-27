import test from 'node:test';
import assert from 'node:assert/strict';
import { mindPackDraft, receiveMindPack } from '../src/handoff.js';
import { datasetFile, fingerprintOf } from '../src/fingerprint.js';
import { dialog } from '../src/dialogs.js';

const state = { did:'seller', canSaveAsset:true, assets:[], listings:[], identities:[], trades:[], demands:[] };
const asset = { title:'经验包', summary:'脱敏经验', tags:['MindPack'] };
const members = [new File(['{}'],'manifest.json'), new File(['abc\ndef'],'units/id/experience.md')];
const file = await datasetFile(members);
const fingerprint = await fingerprintOf(file,'dataset-v1');
const original = { file, asset:{ ...asset, fingerprint } };

test('成员交接与精确 ZIP 指纹一致，复用本人资产且不信任外部身份和样本正文', async () => {
  const first = await mindPackDraft(state,{asset,members,sample:{text:'外部样本'}});
  assert.equal(first.asset.fingerprint,fingerprint);
  assert.equal(first.existing,false);
  assert.equal(first.sample,undefined);
  assert.deepEqual(first.terms,{price:'',license:'use',mode:'bundle',delivery:'key',evidence:''});
  const listDraft = { title:'单独的标题', price:'1000000', license:'train', listingTags:['合集·A'], seller:'someone' };
  const draft = await mindPackDraft({...state,assets:[first.asset]}, { ...original, listDraft, sampleRate:2.5 });
  assert.equal(draft.asset.owner,state.did);
  assert.equal(draft.existing,true);
  assert.equal(draft.sampleRate,2.5);
  assert.equal(draft.asset.title,listDraft.title);
  assert.equal(first.asset.title,asset.title);
  assert.deepEqual(draft.asset.tags,listDraft.listingTags);
});

test('坏包、双重来源、改动指纹、错误条款、过量抽样或无权保存的草稿均不能发布', async () => {
  const bad = new File(['bad'],'bad.zip');
  for (const data of [
    {file:bad}, {file, members}, {asset}, {asset:{...asset,fingerprint:'dataset-v1:'+'0'.repeat(64)}},
    {listDraft:{price:'01'}},{listDraft:{mode:'perUse'}},{listDraft:{delivery:'link'}},{listDraft:{license:'xxx'}},
    {sampleRate:100}, {sampleRate:1.123}, {sampleRate:'10'}, {importTxId:'f'.repeat(64)},
    {listDraft:{importTxId:'f'.repeat(64)}}, {listDraft:{title:' '}},
  ]) await assert.rejects(mindPackDraft(state,{...original,...data}));
  await assert.rejects(mindPackDraft({...state,canSaveAsset:false},original));
  await assert.rejects(mindPackDraft(state,{asset,members:[new File(['x'],'../unit.json')]}));
});

test('交接保留 DATA 的 raw 等级，已登记资产冲突或非法等级提前停止', async () => {
  const rc2 = {...state, chain:{minimum:'500',commission:'10',lockFee:'10'}};
  const listDraft = { importTxId:'f'.repeat(64), price:'1000000' };
  const data = { file, asset:{...original.asset,level:'raw'}, listDraft };
  const draft = await mindPackDraft(rc2, data);
  assert.equal(draft.asset.level, 'raw');
  const assets = [draft.asset];
  assert.equal((await mindPackDraft({...rc2,assets},{...original,listDraft})).asset.level,'raw');
  for (const level of ['processed','other',null]) {
    await assert.rejects(mindPackDraft({...rc2,assets},{...data,asset:{...data.asset,level}}));
  }
  assert.equal(assets[0].level,'raw');
});

test('已上链的交接须显示原交易编号和确认导入，不能回退为新发布', async () => {
  const rc2 = {...state, chain:{minimum:'500',commission:'10',lockFee:'10'}};
  const listDraft = { importTxId:'f'.repeat(64), price:'1000000' };
  const draft = await mindPackDraft(rc2,{ ...original, listDraft });
  const html = dialog(rc2,'list','','','auto',draft);
  assert.ok(html.includes(listDraft.importTxId));
  assert.match(html,/确认导入/);
  assert.doesNotMatch(html,/确认发布<|链上手续费/);
  await assert.rejects(mindPackDraft(rc2,{...original,listDraft:{ ...listDraft, importTxId:null }}));
  await assert.rejects(mindPackDraft(rc2,{asset,members,listDraft}));
});

test('团队插件仅可在 4178 接收本机配对的 MindPack，拒绝错网与旧团队身份',async t => {
  const old = Object.getOwnPropertyDescriptors(globalThis);
  t.after(()=>{
    for (const name of ['location','window','history','MessageChannel']) {
      if (old[name]) Object.defineProperty(globalThis,name,old[name]);
      else delete globalThis[name];
    }
  });
  const team = {plugin:true,team:true,isolated:false};
  // Node's structured clone turns File into Blob. Pass the same browser-style
  // File fixture to the channel so this test exercises the origin checks.
  globalThis.MessageChannel = class {
    port1 = {postMessage(){},close(){}};
    port2 = {postMessage:data=>queueMicrotask(()=>this.port1.onmessage({data})),close(){}};
  };
  const nonce = '5'.repeat(32);
  let contacted=0;
  async function receive(port, chain) {
    globalThis.location = new URL('http://127.0.0.1:'+port+'/#handoff='+nonce);
    globalThis.history = {replaceState(){}};
    globalThis.window = {opener:{postMessage(msg,target,[channel]){
      contacted++;
      assert.deepEqual(msg,{type:'ds-ready/1',nonce});
      assert.equal(target,'http://127.0.0.1:4789');
      channel.postMessage({nonce,...original});
      channel.close();
    }}};
    return receiveMindPack({...state,chain});
  }
  const draft=await receive(4178,team);
  assert.equal(draft.asset.fingerprint,fingerprint);
  draft.handoff.finish({status:'cancelled'});
  for (const [port,chain] of [[4179,team],[4197,team],[4178,{...team,plugin:false}],
    [4178,{...team,isolated:true}], [4178,{...team,team:false,isolated:true}]]) {
    await assert.rejects(receive(port,chain), /MindPack/);
  }
  assert.equal(contacted,1);
});
