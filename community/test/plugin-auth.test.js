import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Readable } from 'node:stream';
import { pluginAuth } from '../rc2/plugin-auth.mjs';

const host='127.0.0.1:4179';
const origin='http://'+host;
const did='a'.repeat(64);
const auth = () => pluginAuth(async ({action}) => action === 'connect' ? {prompt:{id:'login'}} : {did},4179);
async function request(service, path, cookie, data, headers={}) {
  const req=Readable.from(data ? [Buffer.from(JSON.stringify(data))] : []);
  req.headers={host,origin,'content-type':'application/json',cookie,...headers};
  req.method=data ? 'POST' : 'GET';
  const res={
    setHeader(k,v) { if (k === 'Set-Cookie') this.cookie=v; },
    writeHead(code) { this.code=code; return this; },
    end(s) { this.result=JSON.parse(s); }
  };
  res.handled=await service.guard(req,res,'/api/'+path);
  return res;
}
test('只允许市场来源。访客可看广场、样本和高度，不能写入或冒充测试账号',async () => {
  const service=auth();
  assert.throws(()=>pluginAuth(()=>{},4197));
  for (const path of ['community','chain-status']) assert.equal((await request(service,path)).handled,false);
  assert.equal((await request(service,'sample','',{})).handled,false);
  for (const path of ['community','transfer','signals','presence','wallet']) {
    await assert.rejects(request(service,path,'',{}),{code:401});
  }
  for (const h of [{host:'localhost:4179'}, {'x-demo-did':did},{origin:'null'},{'sec-fetch-site':'same-site'}]) {
    await assert.rejects(request(service,'community','',null,h),{code:403});
  }
  await assert.rejects(request(service,'plugin/connect','',{}, {origin:undefined}),{code:403});
});
test('登录挑战与浏览器绑定，授权后轮换会话，断开后拒绝原会话排队的请求',async () => {
  const service=auth();
  const start=await request(service,'plugin/connect','',{snapshot:{}});
  assert.equal(start.code,200);
  const first=start.cookie.split(';')[0], receipt={id:'login',result:{}};
  assert.equal(service.requireDid({cookie:first}),'visitor');
  await assert.rejects(request(service,'plugin/authorize','',receipt),{code:403});
  await assert.rejects(request(service,'plugin/authorize',first,{...receipt,id:'other'}),{code:403});
  const ok=await request(service,'plugin/authorize',first,receipt);
  const cookie=ok.cookie.split(';')[0];
  assert.match(ok.cookie,/Path=\/api; Max-Age=3600; SameSite=Strict; HttpOnly/);
  assert.notEqual(cookie,first);
  await assert.rejects(request(service,'plugin/authorize',first,receipt),{code:403});
  assert.equal(service.requireDid({cookie}),did);
  assert.equal(service.requireDid({cookie:cookie+'; '+cookie}),'visitor');
  await request(service,'plugin/logout',cookie,{});
  assert.throws(()=>service.checkQueued({cookie},did),{code:401});
  assert.equal(service.requireDid({cookie}),'visitor');
});
test('拒绝畸形和过大授权，过期挑战失效',async t => {
  const service=auth();
  await assert.rejects(request(service,'plugin/connect','',[]),{code:400});
  await assert.rejects(request(service,'plugin/connect','',{s:'a'.repeat(16385)}),{code:413});
  const start=await request(service,'plugin/connect','',{snapshot:{}});
  const now=Date.now();
  t.mock.method(Date,'now',()=>now+180000);
  await assert.rejects(request(service,'plugin/authorize',start.cookie.split(';')[0],{id:'login'}),{code:403});
});

const teamHeaders = {host:'127.0.0.1:4178',origin:'http://127.0.0.1:4178'};
function pluginFor(mode,result) {
  return pluginAuth(async ({action}) => action === 'connect' ? {prompt:{id:'login'}} : result,
    mode === 'team' ? 4178 : 4179,mode);
}
async function start(service,snapshot={}) {
  const h = service.mode === 'team' ? teamHeaders : {};
  const challenge=await request(service,'plugin/connect','',{snapshot},h);
  assert.equal(challenge.code,200);
  const cookie=challenge.cookie.split(';')[0];
  return {cookie,authorize:()=>request(service,'plugin/authorize',cookie,{id:'login',result:{}},h)};
}

const marketAddress='xctesttwo:pve6cgvhvvhz60lfwqwkw9nzv89nrhrphgw6avhs0fw6quna4rx06yvtsahs7';
const fundedWallet={network:'xctest2',walletFunding:true,walletOrderFunding:true,
  status:'active',did,address:marketAddress};
const sessionPrompt={id:'login',action:'signMessage',params:{purpose:'session'}};
function teamWallet(result={did},prompt=sessionPrompt) {
  return pluginAuth(async ({action}) => action === 'connect' ? {prompt} : result,4178,'team');
}

test('团队钱包只有签名登录成功后才可用余额下单，退出立即失效',async () => {
  const service=teamWallet();
  const challenge=await start(service,fundedWallet);
  assert.equal(service.walletAccount(challenge),undefined);
  await assert.rejects(request(service,'transfer',challenge.cookie,{},teamHeaders),{code:401});
  const login=await challenge.authorize();
  const cookie=login.cookie.split(';')[0];
  assert.notEqual(cookie,challenge.cookie);
  assert.equal(service.walletAccount(challenge),undefined);
  await assert.rejects(challenge.authorize(),{code:403});
  assert.equal(service.requireDid({cookie}),did);
  assert.equal(service.walletAccount({cookie}),marketAddress);
  assert.equal(service.walletAccount({cookie:cookie+'; '+cookie}),undefined);
  await request(service,'plugin/logout',cookie,{},teamHeaders);
  assert.equal(service.walletAccount({cookie}),undefined);
  assert.throws(()=>service.checkQueued({cookie},did),{code:401});
});

test('团队钱包登录挑战三分钟失效，授权成功一小时后不可再用余额',async t => {
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const service=teamWallet();
  const stale=await start(service,fundedWallet);
  now+=180_000;
  await assert.rejects(stale.authorize(),{code:403});
  assert.equal(service.walletAccount(stale),undefined);
  const challenge=await start(service,fundedWallet);
  now+=179_999;
  const cookie=(await challenge.authorize()).cookie.split(';')[0];
  now+=3_599_999;
  assert.equal(service.walletAccount({cookie}),marketAddress);
  now++;
  assert.equal(service.walletAccount({cookie}),undefined);
  await assert.rejects(request(service,'transfer',cookie,{},teamHeaders),{code:401});
});

test('余额下单仅接受已激活的团队钱包和合法的市场地址，拒绝混入登记交易',async () => {
  const unexpected=async () => assert.fail('非法快照不应发起签名挑战');
  const service=pluginAuth(unexpected,4178,'team');
  for (const changes of [
    {walletOrderFunding:false},{walletOrderFunding:1},{walletOrderFunding:'true'},
    {walletFunding:undefined},{walletFunding:1},{network:'mainnet'},
    {status:'unregistered'},{status:'pending'},{status:undefined},{registrationTxId:did},
    {did:null},{did:[did]},{did:did.toUpperCase()},{did:did.slice(1)},
    {address:marketAddress.slice(1)},{address:[marketAddress]},
    {address:'xctesttwo:yv4lcyh7k73amq37v0mpqrjzn2h7remm6em9jxy6z40k8gsquetesf6yxw8ul'}
  ]) {
    await assert.rejects(start(service,{...fundedWallet,...changes}),{code:403});
  }
  await assert.rejects(start(pluginAuth(unexpected,4179),fundedWallet),{code:403});
});

test('余额下单须通过同一 DID 的登录签名校验，其他用途、登记和错误回执均不可代替',async () => {
  for (const prompt of [
    {...sessionPrompt,action:'connect'},{...sessionPrompt,params:{purpose:'listing'}},{id:'login'}
  ]) {
    await assert.rejects(start(teamWallet({did},prompt),fundedWallet),{code:403});
  }
  for (const result of [{did:'b'.repeat(64)},{did,prompt:sessionPrompt},{did,pending:true},
                         {did,registrationRequired:true},{}]) {
    const service=teamWallet(result);
    const challenge=await start(service,fundedWallet);
    await assert.rejects(challenge.authorize(),{code:403});
    assert.equal(service.walletAccount(challenge),undefined);
    await assert.rejects(challenge.authorize(),{code:403});
  }
});

test('后端拒绝登录签名时不授予余额权限，原挑战不可复用',async () => {
  let attempts=0;
  const service=pluginAuth(async ({action,data}) => {
    if (action === 'connect') return {prompt:sessionPrompt};
    attempts++;
    assert.equal(action,'authorize');
    assert.equal(data.id,sessionPrompt.id);
    throw Error('登录签名无效');
  },4178,'team');
  const challenge=await start(service,fundedWallet);
  await assert.rejects(challenge.authorize(),/登录签名无效/);
  assert.equal(service.requireDid(challenge),'visitor');
  assert.equal(service.walletAccount(challenge),undefined);
  await assert.rejects(challenge.authorize(),{code:403});
  assert.equal(attempts,1);
});

test('相同 DID 的旧版会话不能通过回执或新版登录获得余额下单能力',async () => {
  const service=teamWallet();
  const legacy={...fundedWallet};
  delete legacy.walletOrderFunding;
  const pending=await start(service,legacy);
  const login=await request(service,'plugin/authorize',pending.cookie,
    {id:'login',result:{},walletOrderFunding:true,snapshot:fundedWallet},teamHeaders);
  const old={cookie:login.cookie.split(';')[0]};
  assert.equal(service.requireDid(old),did);
  assert.equal(service.walletAccount(old),undefined);
  const fresh=await (await start(service,fundedWallet)).authorize();
  const current={cookie:fresh.cookie.split(';')[0]};
  assert.equal(service.requireDid(current),did);
  assert.equal(service.walletAccount(current),marketAddress);
  assert.equal(service.walletAccount(old),undefined);
  await request(service,'plugin/logout',old.cookie,{},teamHeaders);
  assert.equal(service.walletAccount(current),marketAddress);
  const again=await (await start(service,legacy)).authorize();
  assert.equal(service.walletAccount({cookie:again.cookie.split(';')[0]}),undefined);
  assert.equal(service.walletAccount(current),marketAddress);
});

for (const mode of ['team','isolated']) {
  test(mode+' 的 DID 登录从授权成功起固定有效一小时，读写均不续期',async t => {
    let now=Date.now();
    t.mock.method(Date,'now',()=>now);
    const service=pluginFor(mode,{did});
    const h=mode==='team' ? teamHeaders : {};
    const challenge=await start(service);
    assert.equal(service.requireDid({cookie:challenge.cookie}),'visitor');
    now+=30_000;
    const login=await challenge.authorize();
    assert.match(login.cookie,/Max-Age=3600;/);
    const cookie=login.cookie.split(';')[0];
    now+=3_599_999;
    assert.equal(service.requireDid({cookie}),did);
    for (const data of [null,{type:'list'}]) {
      const response=await request(service,'community',cookie,data,h);
      assert.equal(response.handled,false);
      assert.equal(response.cookie,undefined);
    }
    now++;
    assert.equal(service.requireDid({cookie}),'visitor');
    assert.throws(()=>service.checkQueued({cookie},did),{code:401});
    await assert.rejects(request(service,'community',cookie,{type:'list'},h),{code:401});
  });
}

test('团队与隔离钱包各自绑定唯一端口，不能共享登录会话或退出状态',async () => {
  for (const [port, mode] of [[4178,'isolated'],[4179,'team'],[4197,'team'],[4178,'unknown']]) {
    assert.throws(()=>pluginAuth(()=>{},port,mode));
  }
  const team = pluginFor('team',{did});
  const isolated = pluginFor('isolated',{did:'b'.repeat(64)});
  await assert.rejects(request(team,'plugin/connect','',{snapshot:{}}),{code:403});
  await assert.rejects(request(isolated,'plugin/connect','',{snapshot:{}},teamHeaders),{code:403});
  const teamCookie=(await (await start(team)).authorize()).cookie.split(';')[0];
  const localCookie=(await (await start(isolated)).authorize()).cookie.split(';')[0];
  assert.notEqual(teamCookie.split('=')[0],localCookie.split('=')[0]);
  const cookie = localCookie+'; '+teamCookie;
  assert.equal(team.requireDid({cookie}),did);
  assert.equal(isolated.requireDid({cookie}),'b'.repeat(64));
  await request(team,'plugin/logout',cookie,{},teamHeaders);
  assert.equal(team.requireDid({cookie}),'visitor');
  assert.equal(isolated.requireDid({cookie}),'b'.repeat(64));
});

test('首次登记准备必须来自团队登录签名，不授予访问权或复用挑战',async () => {
  const guide = {registrationRequired:true,amount:150000,
    address:'xctesttwo:yv4lcyh7k73amq37v0mpqrjzn2h7remm6em9jxy6z40k8gsquetesf6yxw8ul'};
  const service = pluginFor('team',guide);
  const challenge = await start(service);
  const result = await challenge.authorize();
  assert.deepEqual(result.result,guide);
  assert.match(result.cookie,/Max-Age=0/);
  assert.equal(service.requireDid({cookie:challenge.cookie}),'visitor');
  await assert.rejects(challenge.authorize(),{code:403});
  await assert.rejects(request(service,'community',challenge.cookie,{type:'list'},teamHeaders),{code:401});
  for (const value of [{...guide,did},{...guide,amount:1},{...guide,address:guide.address.slice(1)},
                       {...guide,registrationRequired:false}]) {
    await assert.rejects((await start(pluginFor('team',value))).authorize(),{code:403});
  }
  await assert.rejects((await start(pluginFor('isolated',guide))).authorize(),{code:403});
  await assert.rejects(start(pluginAuth(async ()=>guide,4178,'team')),{code:403});
});

test('待登记交易仅返回回执，清除原授权挑战且不能访问私有 API',async () => {
  const pending = {pending:true,txId:'c'.repeat(64)};
  const service = pluginFor('team',pending);
  const challenge = await start(service);
  const result = await challenge.authorize();
  assert.equal(result.code,200);
  assert.deepEqual(result.result,pending);
  assert.match(result.cookie,/^web3ai_plugin_team=; Path=\/api; Max-Age=0; SameSite=Strict; HttpOnly/);
  assert.equal(service.requireDid({cookie:challenge.cookie}),'visitor');
  await assert.rejects(challenge.authorize(),{code:403});
  await assert.rejects(request(service,'wallet',challenge.cookie,null,teamHeaders),{code:401});
  await assert.rejects(request(service,'community',challenge.cookie,{type:'buy'},teamHeaders),{code:401});
});

test('拒绝跨环境、非交易号、附带身份及错误阶段的待确认回执',async () => {
  const pending = {pending:true,txId:'e'.repeat(64)};
  for (const [mode,value] of [
    ['isolated',pending], ['team',{...pending,did}], ['team',{...pending,pending:false}],
    ['team',{...pending,txId:'x'.repeat(64)}], ['team',{pending:true}], ['team',{...pending,txId:[did]}]
  ]) {
    const service = pluginFor(mode,value);
    const challenge = await start(service);
    await assert.rejects(challenge.authorize(),{code:403});
    assert.equal(service.requireDid({cookie:challenge.cookie}),'visitor');
  }
  for (const value of [{did},pending]) {
    const service = pluginAuth(async ()=>value,4178,'team');
    await assert.rejects(start(service),{code:403});
  }
});
