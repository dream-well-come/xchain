import test from 'node:test';
import assert from 'node:assert/strict';
import { configureTools, handoffOrigin, mindPackLink } from '../src/mindpack-entry.js';
import { mindPackDraft, receiveMindPack } from '../src/handoff.js';
import { datasetFile, fingerprintOf } from '../src/fingerprint.js';
import { handoffDataset } from '../integration/tool-handoff.mjs';

const market = 'https://market.example.org', site = 'https://tools.example.org', local = 'http://127.0.0.1:4789';
const state = {
  did:'user', canSaveAsset:true, assets:[], listings:[], trades:[],
  chain:{team:true,plugin:true,isolated:false},
};
const members = [new File(['private bytes'], 'unit.txt')];
const asset = {title:'数据包', summary:'公开说明', tags:['资料']};
const nonce = '4'.repeat(32);

function mockGlobals(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
    Object.defineProperty(globalThis, key, {value, configurable:true, writable:true});
  }
}

test('HTTPS 工具交接仅采用明确配置的来源、匹配的窗口与一次性随机值', async t => {
  const messages = [];
  mockGlobals(t, {
    location:new URL(market), history:{ replaceState(){ location.hash = ''; } }, window:{},
    MessageChannel:class {
      port1 = {close(){}, postMessage(data){ messages.push(data); }};
      port2 = {postMessage:data=>this.port1.onmessage?.({data})};
    }
  });
  assert.equal(mindPackLink(market), '');
  for (const source of ['*',market,'http://tools.example.org','https://tools.example.org/',
    'https://user@tools.example.org','https://tools.example.org:443', 'https://*.example.org',
    'https://tools.example.org/path','https://tools.example.org/?q=1','https://tools.localhost',
    'https://wallet.xchain-team.workers.dev','https://faucet.xchain-team.workers.dev','http://localhost:4789','http://127.0.0.1:4788']) {
    assert.throws(() => configureTools({origin:market, toolOrigins:[source]}));
  }
  assert.throws(() => configureTools({origin:site, toolOrigins:[local]}));
  const toolOrigins = [site, local];
  configureTools({origin:market, toolOrigins});
  toolOrigins.push('https://later.example.org');
  assert.equal(handoffOrigin(market, 'https://later.example.org'), '');
  assert.throws(() => configureTools({origin:market, toolOrigins:[site]}));
  assert.ok(mindPackLink(market).includes(local+'/'));
  let contacts = 0;
  function open(hash, expected = site, token = nonce) {
    location.hash = hash;
    window.opener = {postMessage(message,target,[channel]) {
      contacts++;
      assert.equal(target, expected);
      assert.deepEqual(message,{type:'ds-ready/1', nonce});
      channel.postMessage({nonce:token,members,asset,actor:'attacker',sampleRate:99, sample:{text:'external'}});
      channel.postMessage({nonce, members, asset:{...asset, title:'second'}});
    }};
  }
  const hash = '#handoff='+nonce, third = hash+'&tool='+encodeURIComponent(site);
  for (const bad of [third+'other',third+'&tool='+site,hash+'&tool=*',hash+'&tool=%',hash+'a',
    '#handoff=short', hash+'&tool='+encodeURIComponent(site+'.bad')]) {
    open(bad);
    await assert.rejects(receiveMindPack(state));
    assert.equal(location.hash,'');
    assert.equal(window.opener,null);
  }
  for (const change of [{team:false}, {isolated:true}, {plugin:false}, {identityStatus:'retired'}]) {
    open(third);
    await assert.rejects(receiveMindPack({...state,chain:{...state.chain,...change}}));
  }
  for (const bad of [{did:''},{canSaveAsset:false}]) {
    open(third);
    await assert.rejects(receiveMindPack({...state,...bad}));
  }
  for (const change of [{top:{}},{opener:null},{opener:{closed:true}}]) {
    open(third);
    Object.assign(window,change);
    await assert.rejects(receiveMindPack(state));
    delete window.top;
  }
  assert.equal(contacts,0);
  open(third,site,'unmatched');
  await assert.rejects(receiveMindPack(state));
  assert.equal(messages.pop().status,'rejected');
  for (const [selector, origin] of [[third,site],[hash,local]]) {
    open(selector,origin);
    const first = await receiveMindPack(state);
    assert.equal(first.asset.title,asset.title);
    assert.equal(first.asset.owner,state.did);
    assert.equal(first.sampleRate,99);
    assert.equal(first.sample,undefined);
    assert.equal(first.handoff.origin,origin);
    const listingId='1'.repeat(64);
    first.handoff.finish({status:'saved',listingId, did:'never-return-this'});
    first.handoff.finish({status:'cancelled'});
    assert.deepEqual(messages.splice(0),[{status:'confirmed',listingId}]);
    await assert.rejects(receiveMindPack(state));
  }
});

test('只有站点显式允许逐次询问才能请求接收，链接无法授权，管理员限制优先', async t => {
  mockGlobals(t,{location:new URL(market)});
  for (const allowUserTools of [undefined, false, 'true', 1, true]) {
    // One module instance per simulated deployment, just like a fresh tab.
    const rules = await import('../src/mindpack-entry.js?policy='+typeof allowUserTools+allowUserTools);
    rules.configureTools({origin:market,toolOrigins:[local],allowUserTools});
    assert.equal(rules.handoffOrigin(market,site),'');
    assert.equal(rules.canAskForTool(market,site),allowUserTools === true);
    assert.equal(rules.canAskForTool(market,'https://xn--fsqu00a.example.org'),allowUserTools === true);
    assert.equal(rules.canAskForTool(site,market),false);
    for (const bad of [undefined, market, local, 'https://user@tools.example.org',
      'https://tools.example.org:443','https://*.example.org',site+'/','https://tools.localhost',
      'https://127.0.0.1','http://tools.example.org','https://wallet.xchain-team.workers.dev',
      'https://faucet.xchain-team.workers.dev','https://xn--a.example.org','https://tools.xn--xx.org',
      'https://tools.example.org\n']) {
      assert.equal(rules.canAskForTool(market,bad),false);
    }
  }
  const disabled = await import('../src/mindpack-entry.js?policy=disabled');
  disabled.configureTools({origin:market,toolOrigins:[],allowUserTools:false});
  assert.equal(disabled.mindPackLink(market),'');
  assert.equal(disabled.handoffOrigin(market),'');
  assert.equal(disabled.canAskForTool(market,site),false);
});

test('草稿遵守转售、金额、路径与指纹限制', async () => {
  for (const price of ['2100000000000001','9'.repeat(1024)]) {
    await assert.rejects(mindPackDraft(state,{asset, members, listDraft:{price}}));
  }
  const file = await datasetFile(members);
  const fingerprint = await fingerprintOf(file,'sha256');
  const trade = {buyer:state.did,seller:'seller',network:'xctest2',delivered:true,license:'use',delivery:'key',fingerprint};
  await assert.rejects(mindPackDraft({...state,trades:[trade]},{asset,members}), /转售/);
  await assert.rejects(mindPackDraft(state,{asset, members, file:null}));
  await assert.rejects(mindPackDraft(state,{asset, members:[new File(['a'],'a'),new File(['b'],'a/b')]}));
});

test('工具客户端只转交公开字段和选择的文件，拒绝错误来源、错误窗口、过期随机值和重复回执', async t => {
  const target = {};
  let href, handler;
  mockGlobals(t,{
    location:new URL(site), navigator:{userActivation:{isActive:true}},
    window:{
      open:url=>{ href=url;return target; },
      addEventListener:(name,cb)=>{handler=cb;},
      removeEventListener:()=>{handler=null;},
    },
  });
  for (const bad of ['http://market.example.org',market+'/path',site,'*','https://xn--a.example.org']) {
    await assert.rejects(handoffDataset(bad,{asset,members}));
  }
  navigator.userActivation.isActive = false;
  await assert.rejects(handoffDataset(market,{asset,members}));
  navigator.userActivation.isActive = true;
  const result = handoffDataset(market,{
    asset:{...asset, privateNotes:'private'},members, sampleRate:50,actor:'attacker',listDraft:{price:'100000',secret:'secret'},
  });
  const url = new URL(href), params = new URLSearchParams(url.hash.slice(1));
  assert.equal(url.origin,market);
  assert.equal(params.get('tool'),site);
  assert.equal(url.search,'');
  const token = params.get('handoff');
  assert.match(token,/^[\da-f]{32}$/);
  const deliveries=[];
  const port = {postMessage(data){deliveries.push(data);},close(){}};
  const response = {isTrusted:true, source:target, origin:market, data:{type:'ds-ready/1',nonce:token}, ports:[port]};
  for (const mismatch of [{source:{}},{origin:market+'.example'},{ports:[]},{isTrusted:false},
    {data:{...response.data,nonce:'stale'}}]) handler({...response,...mismatch});
  assert.equal(deliveries.length,0);
  handler(response);
  assert.equal(handler,null);
  assert.equal(deliveries.length,1);
  const sent=deliveries[0];
  assert.equal(sent.actor,undefined);
  assert.equal(sent.sampleRate,50);
  assert.equal(sent.listDraft.secret,undefined);
  assert.equal(sent.asset.privateNotes,undefined);
  assert.equal(sent.members[0].lastModified,0);
  const draft = await mindPackDraft(state,sent);
  assert.equal(draft.terms.price,'100000');
  port.onmessage({data:{status:'cancelled',did:'never-return-this'}});
  assert.deepEqual(await result,{status:'cancelled',listingId:undefined,txId:undefined});
});
