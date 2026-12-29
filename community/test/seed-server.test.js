import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {request} from 'node:http';
import {EventEmitter, once} from 'node:events';
import {mkdtempSync, realpathSync, writeFileSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {suiteRoot} from '../rc2/suite.mjs';
import {join} from 'node:path';
import {privateBoard, seedConfig, seedGuard, seedSnapshot, workerEnv, writeBudget} from '../rc2/seed.mjs';
import {pluginAuth} from '../rc2/plugin-auth.mjs';
import {walletBuilds} from '../src/wallet-release.js';
import {configureModelOrigins, createConnection} from '../src/connection.js';
import {configureRelay, connectPeer} from '../src/rtc.js';
import {reputation} from '../src/reputation.js';
import {resale} from '../src/rights.js';

const host = 'market.example.org', origin = 'https://' + host;
const headers = {host, 'x-forwarded-proto':'https','x-real-ip':'192.0.2.1'};
const provider = join(suiteRoot({}), 'scripts/team/lite_site.py');
const alice = 'a'.repeat(64), bob = 'b'.repeat(64), carol = 'c'.repeat(64);
const sample = Buffer.from('test fixture');
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(),'seed-test-')));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const release = { ...walletBuilds.team, origin, sha256:createHash('sha256').update(sample).digest('hex') };
  writeFileSync(join(dir,release.file),sample);
  writeFileSync(join(dir,'release.json'),JSON.stringify(release));
  const env = {WEB3AI_PLUGIN:'team', WEB3AI_PUBLIC_ORIGIN:origin, PORT:'8418',
    WEB3AI_LITE_HOME:dir, WEB3AI_WALLET_DIR:dir};
  const config = change => seedConfig({...env,...change},provider,join(dir,'board.db'));
  return {env,dir,config};
}
function state(did = 'visitor') {
  return {did,identities:[alice,bob,carol].map(did=>({did})),demands:[],offers:[],statements:[],
    assets:[],listings:[{seller:alice}],trades:[],reviews:[],
    chain:{plugin:true,team:true,isolated:false,guest:did==='visitor',height:2073}};
}

test('公开模式不接受本机包、混合链配置、其他来源或无效摘要', t => {
  const {env,dir,config} = fixture(t);
  assert.equal(seedConfig({},null,null),null);
  assert.deepEqual(config().archive,sample);
  assert.equal(config().publicConfig.allowUserTools,true);
  assert.deepEqual(config().publicConfig.dataOrigins,[]);
  const site = config({WEB3AI_DATA_ORIGINS:'https://files.example.org'});
  assert.deepEqual(site.publicConfig.dataOrigins,['https://files.example.org']);
  assert.deepEqual(site.publicConfig.modelOrigins,[]);
  assert.equal(config({WEB3AI_TOOL_ORIGINS:''}).publicConfig.allowUserTools,false);
  for (const change of [{WEB3AI_PUBLIC_ORIGIN:'http://'+host},{WEB3AI_PUBLIC_ORIGIN:origin+'/'},
    {WEB3AI_PUBLIC_ORIGIN:'https://other.example.org'},{WEB3AI_PLUGIN:'isolated'},
    {WEB3AI_CLAIM_HOME:dir},{WEB3AI_TEAM:'1'},{PORT:'80'},{WEB3AI_TOOL_ORIGINS:'*'},
    {WEB3AI_MODEL_ORIGINS:origin},{WEB3AI_TOOL_ORIGINS:'http://localhost:4789'},
    {WEB3AI_DATA_ORIGINS:origin},{WEB3AI_DATA_ORIGINS:'*'},{WEB3AI_DATA_ORIGINS:'http://files.example.org'},
    {ICE_SERVERS:'[{}]'},{WEB3AI_TURN_URL:'turns:turn.example.org'}])
    assert.throws(()=>config(change));
  assert.throws(()=>seedConfig(env,provider+'/other',join(dir,'board.db')));
  writeFileSync(join(dir,walletBuilds.team.file),'changed');
  assert.throws(()=>config());
});

test('网页仅打开已初始化的私有数据库，不给 SDK 中继秘密', t => {
  const {env,dir,config} = fixture(t);
  assert.throws(()=>privateBoard(dir));
  for (const file of ['chain.db','seed.json']) writeFileSync(join(dir,file),'test',{mode:0o600});
  privateBoard(dir);
  symlinkSync('chain.db',join(dir,'board.db'));
  assert.throws(()=>privateBoard(dir));
  const turn = {WEB3AI_TURN_URL:'turns:turn.example.org:5349?transport=tcp',WEB3AI_TURN_SECRET:'x'.repeat(48)};
  const site = config(turn);
  assert.equal(site.publicConfig.relayOnly,true);
  assert.ok(!JSON.stringify(site.publicConfig).includes(turn.WEB3AI_TURN_SECRET));
  assert.notEqual(site.ice()[0].username,site.ice()[0].username);
  assert.equal(workerEnv({...env,...turn}).WEB3AI_TURN_SECRET,undefined);
});

test('第三方获得的字段足以核验原有评分及转售条件，不含私有交付资料', () => {
  for (const delta of [5,6,36,37]) for (const delivered of [true,false]) {
    const s = state(carol);
    const trade = {id:'t',seller:alice,buyer:bob,amount:'100',fingerprint:'sha256:'+alice,
      network:'xctest2',status:'confirmed',settlement:'claimed',txId:alice,lockTxId:bob,blockHash:carol,
      lockBlockHash:alice,lockHeight:2073,height:2073+delta,lockIndex:1,index:2,delivered,
      license:'use',delivery:'key',permissions:{},cloudRevision:3,termsHash:carol,maxTotal:'200',
      fundingHeight:2072,termsTxId:carol};
    s.trades.push(trade,trade,{id:'pending',seller:alice,buyer:bob,status:'ordered'});
    s.reviews.push({id:'r',author:bob,tradeId:'t',text:'review',score:4});
    const before = reputation(alice,s.trades,s.reviews);
    const rights = resale(s,trade.fingerprint,bob);
    seedSnapshot(s);
    assert.equal(s.trades.length,2);
    for (const k of ['permissions','cloudRevision','termsHash','maxTotal','fundingHeight','termsTxId']) assert.ok(!(k in s.trades[0]));
    const after = reputation(alice,s.trades,s.reviews);
    assert.deepEqual([after.score,after.tradeCount,after.counterparties],[before.score,before.tradeCount,before.counterparties]);
    assert.equal(after.score,delivered && [6,36].includes(delta) ? 4 : 0);
    // 未签收的旧记录缺少标记时不能冒充新版评价，标记合法时才纳入。
    for (const unaccepted of [false, 'true', true]) {
      const marked = {...s.reviews[0],unaccepted};
      const result = reputation(alice,s.trades,[marked]);
      assert.equal(result.score, unaccepted === true && [6,36].includes(delta) ? 4 : 0);
    }
    assert.deepEqual(resale(s,trade.fingerprint,bob),rights);
    const owner = state(bob);
    owner.trades.push(trade);
    seedSnapshot(owner);
    assert.equal(owner.trades[0],trade);
  }
});

test('访客无法枚举已登记钱包或私有资产，拒绝错误链和身份', () => {
  const guest = state();
  guest.chain.protocolBalance = '900';
  guest.assets.push({owner:alice});
  guest.reviews.push({author:bob,text:'仅登录后可见',tradeId:'t',score:4});
  seedSnapshot(guest);
  assert.deepEqual(guest.identities,[{did:alice}]);
  assert.deepEqual(guest.reviews,[]);
  assert.equal(guest.assets.length,0);
  assert.equal(guest.chain.protocolBalance,undefined);
  for (const change of [{height:2072},{isolated:true},{guest:false},{team:false},{plugin:false}])
    assert.throws(()=>seedSnapshot({...state(),chain:{...state().chain,...change}}));
  assert.throws(()=>seedSnapshot(state('demo')));
});

test('登录速率与大请求并发有界，连接结束或到期后恢复', t => {
  let now = 0;
  const guard = seedGuard(fixture(t).config(),()=>now);
  const call = (url='/api/plugin/connect',size=8) => {
    const res = Object.assign(new EventEmitter(),{setHeader(){}});
    guard({url,method:'POST',socket:{remoteAddress:'127.0.0.1'},headersDistinct:{},
      headers:{...headers,'content-type':'application/json','content-length':String(size)}},res);
    return res;
  };
  for (let i=0;i<30;i++) call().emit('close');
  assert.throws(()=>call(),{code:429});
  now = 60000;
  call().emit('close');
  const big = ()=>call('/api/community',2**20);
  const responses = Array.from({length:4},big);
  assert.throws(big,{code:429});
  responses.pop().emit('close');
  big().emit('close');
  assert.throws(()=>call('/api/community',14*1024**2),{code:413});
});

test('同一 DID 共享持久写入限额，不影响其他用户，到期恢复', () => {
  let now = 0;
  const charge = writeBudget(()=>now);
  for (let i=0;i<90;i++) charge(alice,512);
  assert.throws(()=>charge(alice,512),{code:429});
  for (let i=0;i<4;i++) charge(bob,12*1024**2);
  assert.throws(()=>charge(bob,1),{code:429});
  now += 60000;
  charge(alice,1);
  charge(bob,1);
});

test('模型调用仅限独立的受信服务，配置中继时浏览器禁止回落直连', async t => {
  const args = {modelId:'sample',endpoint:'https://model.example.org/v1'};
  configureModelOrigins([]);
  assert.throws(()=>createConnection(args));
  configureModelOrigins(['https://model.example.org']);
  assert.ok(createConnection(args));
  assert.throws(()=>createConnection({...args,endpoint:'https://model.example.org.example.com/v1'}));
  let options;
  const old = globalThis.RTCPeerConnection;
  t.after(()=>{ configureRelay(false); globalThis.RTCPeerConnection = old; });
  globalThis.RTCPeerConnection = class {
    constructor(config) { options = config; throw Error('stop after config'); }
  };
  configureRelay(true);
  await assert.rejects(connectPeer({role:'buyer',context:'test',publicKey:'test'}),/stop after config/);
  assert.equal(options.iceTransportPolicy,'relay');
});

test('真实 HTTP 守卫、会话轮换、撤销和跨域拒绝，链调用采用固定夹具', async t => {
  const site = fixture(t).config();
  const plugin = pluginAuth(async ({action},check)=>{
    check();
    return action==='connect' ? {prompt:{id:'challenge'}} : {did:bob};
  },8418,'team',site);
  const prior = process.env.PORT;
  process.env.PORT = '0';
  const {serveDemo} = await import('../demo/server.js?fixture');
  if (prior === undefined) delete process.env.PORT; else process.env.PORT=prior;
  const walletSync = {phase:'indexing',height:128,target:4035};
  const server = serveDemo({site,plugin,extension:{status:()=>walletSync},forRequest(h) {
    const did = plugin.requireDid(h);
    return {did, read:()=>state(did), readSample:()=>({text:'public'}),
      execute(){ throw Error('/private/data/store'); }};
  }});
  t.after(()=>{ plugin.close(); server.close(); server.closeAllConnections(); });
  await once(server,'listening');
  function query(path,data,extra={}) {
    const body = data && JSON.stringify(data);
    return new Promise((resolve,reject)=>{
      const req = request({host:'127.0.0.1',port:server.address().port,path,method:body?'POST':'GET',
        headers:{...headers,...(body?{origin,'content-length':Buffer.byteLength(body),'content-type':'application/json'}:{}),...extra}},
      res=>{
        const chunks = [];
        res.on('data',c=>chunks.push(c));
        res.on('end',()=>resolve({code:res.statusCode,h:res.headers,body:Buffer.concat(chunks).toString()}));
      });
      req.on('error',reject);
      req.end(body);
    });
  }
  const market = '/api/community';
  const result = await query('/api/seed-config');
  assert.deepEqual(JSON.parse(result.body),{...site.publicConfig,walletSync});
  assert.equal((await query('/api/seed-config',{})).code,404);
  assert.equal((await query('/api/seed-config',null,{origin:'https://other.example.org'})).code,403);
  assert.match(result.h['content-security-policy'],/frame-ancestors 'none'/);
  assert.equal(result.h['cache-control'],'no-store');
  for (const h of [{host:'localhost'},{'x-forwarded-proto':'http'},{'x-real-ip':'bad'},
    {'sec-fetch-site':'same-site'},{'x-demo-did':bob},{'x-forwarded-for':'192.0.2.5'},{origin:'null'}])
    assert.equal((await query(market,null,h)).code,403);
  for (const path of ['/api/wallet','/api/team-health','/demo/server.js','/rc2/seed.mjs','/api/community?did='+bob])
    assert.equal((await query(path)).code,404);
  assert.equal((await query('/api/sample',{listingId:'x'})).code,200);
  assert.equal((await query('/api/ice')).code,401);
  assert.equal((await query(market,{actor:bob})).code,401);
  const login = await query('/api/plugin/connect',{});
  assert.equal(login.code,200);
  const cookie = r=>r.h['set-cookie'][0].split(';')[0];
  const pending = {cookie:cookie(login)};
  const sign = ()=>query('/api/plugin/authorize',{id:'challenge'},pending);
  const ok = await sign();
  assert.match(ok.h['set-cookie'][0],/^__Host-web3ai_seed=[a-f0-9]{64}; Path=\/; Secure; Max-Age=3600; SameSite=Strict; HttpOnly$/);
  assert.equal((await sign()).code,403);
  const auth = {cookie:cookie(ok)};
  assert.equal(JSON.parse((await query(market,null,auth)).body).did,bob);
  assert.equal((await query(market,{actor:alice},auth)).code,403);
  assert.equal((await query(market,{actor:bob},{...auth,origin:'https://tool.example.org'})).code,403);
  assert.doesNotMatch((await query(market,{actor:bob},auth)).body,/private\/data/);
  assert.equal((await query('/api/plugin/logout',{},auth)).code,200);
  assert.throws(()=>plugin.checkQueued(auth,bob),{code:401});
  assert.equal((await query('/api/ice',null,auth)).code,401);
});
