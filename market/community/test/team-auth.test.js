import { test } from 'node:test';
import { Readable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import assert from 'node:assert/strict';
import { teamAuth, teamSummary, walletAction } from '../rc2/team-auth.mjs';

const port = 4197, origin = 'http://127.0.0.1:'+port;
const headers = {host:'127.0.0.1:'+port, origin, 'sec-fetch-site':'same-origin','content-type':'application/json'};
const session = '/api/session';
const roles = ['buyer','seller','refund'];
const random = () => randomBytes(32).toString('base64url');
const access = Object.fromEntries(roles.map(role=>[role,random()]));
const identities = Object.fromEntries(roles.map(role=>[role,randomBytes(32).toString('hex')]));
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'web3ai-auth-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(join(dir,'access.json'),JSON.stringify(access),{mode:0o600});
  writeFileSync(join(dir,'identities.json'),JSON.stringify(identities),{mode:0o600});
  let now = 0;
  const team = teamAuth(dir,port,()=>now);
  return {dir,team,advance:n=>{now+=n;}};
}
function request(data,custom) {
  const req = Readable.from(data ? [Buffer.from(JSON.stringify(data))] : []);
  Object.assign(req,{headers:{...headers,...custom},method:data ? 'POST':'GET'});
  return req;
}
function response() {
  return {setHeader(k,v) {this[k]=v;},writeHead(n) {this.status=n;return this;},end(body) {this.body=JSON.parse(body);}};
}
async function login(team,token=access.buyer,custom) {
  const res=response();
  await team.guard(request({token},custom),res,'/api/login');
  return {cookie:res['Set-Cookie'].split(';')[0],res};
}
test('配置要求角色和 DID 一一对应，拒绝宽权限和身份复用', t=>{
  const {dir}=fixture(t);
  assert.throws(()=>teamAuth('',port));
  chmodSync(join(dir,'access.json'),0o644);
  assert.throws(()=>teamAuth(dir,port));
  chmodSync(join(dir,'access.json'),0o600);
  writeFileSync(join(dir,'identities.json'),JSON.stringify({...identities,buyer:identities.seller}));
  assert.throws(()=>teamAuth(dir,port));
});
test('原授权码不会写入 Cookie，退出立即销毁随机会话', async t=>{
  const {team}=fixture(t);
  await assert.rejects(team.guard(request(null),response(),session),{code:401});
  await assert.rejects(login(team,random()),{code:401});
  const {cookie,res}=await login(team);
  assert.match(res['Set-Cookie'],/^web3ai_team_4197=[\w-]{43}; HttpOnly; SameSite=Strict; Path=\/api$/);
  assert(!cookie.includes(access.buyer));
  assert.deepEqual(res.body,{role:'buyer',did:identities.buyer});
  assert.equal(team.requireDid({cookie}),identities.buyer);
  await team.guard(request({},{cookie}),res,'/api/logout');
  assert.match(res['Set-Cookie'],/Max-Age=0/);
  assert.throws(()=>team.requireDid({cookie}),{code:401});
});
test('禁止伪造身份、跨端口、跨域以及缺少来源的写操作',async t=>{
  const {team}=fixture(t);
  for (const h of [{host:'127.0.0.1:4198'},{origin:'http://127.0.0.1:4198'},
    {origin:undefined},{'sec-fetch-site':'same-site'},{'x-demo-did':identities.seller}]) {
    await assert.rejects(login(team,access.buyer,h),{code:403});
  }
  await assert.rejects(login(team,access.buyer,{'content-type':'text/plain'}),{code:415});
  const {cookie}=await login(team);
  assert.throws(()=>team.requireDid({cookie},identities.seller),{code:403});
  assert.throws(()=>team.requireDid({cookie:cookie+'; '+cookie}),{code:401});
});
test('切换角色注销旧会话，独立配置不受影响，闲置超时释放', async t=>{
  const {team,advance}=fixture(t);
  const {cookie}=await login(team);
  const second=await login(team,access.refund);
  const switched=await login(team,access.seller,{cookie});
  assert.throws(()=>team.requireDid({cookie}),{code:401});
  assert.equal(team.requireDid(second),identities.refund);
  assert.equal(team.requireDid(switched),identities.seller);
  advance(12*3600000);
  assert.throws(()=>team.requireDid(switched),{code:401});
});
test('私聊绑定只识别本次工作台会话，不会替另一方续期',async t=>{
  const {team,advance}=fixture(t);
  const first=await login(team), second=await login(team);
  const x=team.chatSession(first), y=team.chatSession(second);
  assert.equal(x,team.chatSession(first));
  assert.notEqual(x,y);
  assert.deepEqual(Object.keys(x),['expired']);
  await login(team,access.seller,{cookie:first.cookie});
  assert.equal(x.expired,true);
  assert.throws(()=>team.chatSession(first),{code:401});
  advance(12*3600000-1);
  assert.equal(y.expired,false);
  advance(1);
  assert.equal(y.expired,true);
});
test('仅转发已授权角色的规范转账报价和原交易编号',async t=>{
  const {team}=fixture(t);
  const {cookie}=await login(team);
  const address='xctesttwo:yv4lcyh7k73amq37v0mpqrjzn2h7remm6em9jxy6z40k8gsquetesf6yxw8ul';
  const did=identities.buyer, amount='1000000', quoteId='a'.repeat(64),txId='b'.repeat(64);
  const calls=[];
  const host={team,forRequest:async()=>({did,walletAction:(op,data)=>{
    calls.push({op,data});
    return op==='quote' ? {address,amount,quoteId,total:'1003885',fee:'3885',change:'0',private:'omit'}
      : {txId,status:'pending',private:'omit'};
  }})};
  async function action(op,data) {
    const res=response();
    await walletAction(request(data,{cookie}),res,'/api/wallet/'+op,host);
    return res.body;
  }
  for (const p of [{amount:1000000},{amount:'1e7'},{amount:'01'},{to:address},{quoteId},{address:'xctesttwo:q'}]) {
    await assert.rejects(action('quote',{address,amount,did,...p}),{code:400});
  }
  await assert.rejects(action('send',{address,amount,did:identities.seller,quoteId}),{code:403});
  await assert.rejects(action('retry',{txId,did,raw:'x'}),{code:400});
  assert.equal(calls.length,0);
  assert.deepEqual(await action('quote',{address,amount,did}),{address,amount,quoteId,total:'1003885',fee:'3885',change:'0'});
  assert.deepEqual(await action('send',{address,amount,did,quoteId}),{txId,status:'pending'});
  assert.deepEqual(await action('retry',{did,txId}),{txId,status:'pending'});
  assert.deepEqual(calls,[{op:'quote',data:{address,amount}},{op:'send',data:{address,amount,quoteId}},{op:'retry',data:{txId}}]);
});
test('团队余额响应只公开允许的账户明细，拒绝串号',()=>{
  const did=identities.buyer;
  const data={did,mode:'team',height:14,network:'xctest2',connected:true,name:'测试买家',
    address:'xctesttwo:yv4lcyh7k73amq37v0mpqrjzn2h7remm6em9jxy6z40k8gsquetesf6yxw8ul',
    marketAddress:'xctesttwo:pve6cgvhvvhz60lfwqwkw9nzv89nrhrphgw6avhs0fw6quna4rx06yvtsahs7',
    ordinary:'1',market:'2',available:'3',reserved:'0',pending:'0',history:[],unresolved:[]};
  assert.deepEqual(teamSummary({...data,signer:'not-public'},did),data);
  assert.throws(()=>teamSummary(data,identities.seller));
});
