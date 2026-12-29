import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { PassThrough, Readable } from 'node:stream';
import { setImmediate as frame } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { teamAuth, teamHealth } from '../rc2/team-auth.mjs';
import { gatewayBridge, watchGateway } from '../rc2/server.mjs';

const host = '127.0.0.1:4197';
const origin = 'http://'+host;
const probe = {method:'GET',socket:{remoteAddress:'127.0.0.1'},headers:{host,'x-web3ai-probe':'r9'}};
function response() {
  return {setHeader(k,v){this[k]=v;},writeHead(n){this.status=n;return this;},end(body){this.body=JSON.parse(body);}};
}
test('健康接口仅允许受限回环探测，拒绝浏览器、跨入口、请求正文及写入', async ()=>{
  const service = {teamHealth(){throw Error('unexpected call');}};
  for (const req of [{method:'POST'},{socket:{remoteAddress:'192.0.2.1'}}, ...[
    {'x-web3ai-probe':''}, {host:'127.0.0.1:4178'}, {origin}, {cookie:'abc'}, {'sec-fetch-site':'same-origin'},
    {authorization:'test'}, {'x-demo-did':'test'}, {'content-length':'256'}, {'transfer-encoding':'chunked'}
  ].map(headers=>({headers:{...probe.headers,...headers}}))]) {
    const res = response();
    await teamHealth({...probe,...req}, res, service);
    assert.equal(res.status,403);
    assert.deepEqual(res.body,{ready:false});
  }
});
test('健康结果只给出就绪、网络、链高和心跳年龄。过期或异常返回 503',async()=>{
  const good = {ready:true, network:'xctest2', height:3000, claimantAgeMs:2300};
  for (const data of [{ready:false},{network:'isolated'},{height:10},{claimantAgeMs:-1},{claimantAgeMs:30001},null]){
    const res=response();
    await teamHealth(probe,res,{teamHealth(){
      if (!data) throw Error('fixture detail');
      return {...good,...data};
    }});
    assert.equal(res.status,503);
    assert.deepEqual(res.body,{ready:false});
  }
  const res = response();
  await teamHealth(probe,res,{teamHealth:()=>({...good,identifier:'hidden'})});
  assert.equal(res.status,200);
  assert.deepEqual(res.body,good);
});

async function gateway(t) {
  const process = Object.assign(new EventEmitter(), {stdin:new PassThrough(), stdout:new PassThrough()});
  const bridge = gatewayBridge(process);
  const sent=[];
  process.stdin.on('data',line=>sent.push(JSON.parse(line)));
  const reply = value=>process.stdout.write(JSON.stringify(value)+'\n');
  reply({ready:true});
  await bridge.ready;
  t.after(()=>bridge.stop());
  return {bridge,sent,reply,process};
}
async function auth(t) {
  const dir = mkdtempSync(join(tmpdir(),'r9-offline-queue-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const roles=['seller','buyer','refund'];
  const codes=Object.fromEntries(roles.map(k=>[k,randomBytes(32).toString('base64url')]));
  const ids=Object.fromEntries(roles.map(k=>[k,randomBytes(32).toString('hex')]));
  for(const [name,v] of [['access',codes],['identities',ids]]){
    writeFileSync(join(dir,name+'.json'),JSON.stringify(v),{mode:0o600});
  }
  let elapsed=0;
  const team=teamAuth(dir,4197,Date.now,()=>elapsed);
  async function post(route,cookie,body) {
    const headers={host,origin,cookie,'content-type':'application/json'};
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]),{method:'POST',headers});
    const res = response();
    await team.guard(req,res,route);
    return {req,res,headers};
  }
  const auth=await post('/api/login',undefined,{token:codes.buyer});
  const cookie=auth.res['Set-Cookie'].split(';')[0];
  const {req,res,headers}=await post('/api/wallet/send',cookie,{});
  return {
    verify:()=>team.checkQueued(headers,ids.buyer),
    logout:()=>post('/api/logout',cookie,{}),
    switchRole:()=>post('/api/login',cookie,{token:codes.seller}),
    expire:()=>{elapsed=12000;},
    disconnected:()=>{res.destroyed=true;},
    aborted:()=>{req.aborted=true;},
  };
}
for(const [action,status] of [['logout',401],['switchRole',401],['expire',503],['disconnected',503],['aborted',503]]) {
  test('排队中发生 '+action+'，不再向网关发送签名或交易指令',async t=>{
    const {bridge,sent,reply}=await gateway(t), session=await auth(t);
    const first=bridge.call({op:'snapshot'});
    const queued=['send','retry','transfer','submit','importRecord'].map(op=>
      assert.rejects(bridge.call({op},session.verify),{code:status}));
    await frame();
    assert.deepEqual(sent,[{op:'snapshot'}]);
    await session[action]();
    reply({result:'ok'});
    assert.equal(await first,'ok');
    await Promise.all(queued);
    assert.deepEqual(sent,[{op:'snapshot'}]);
    const next=bridge.call({op:'teamHealth'});
    await frame();
    reply({result:'ok'});
    assert.equal(await next,'ok');
  });
}
test('已下发写请求超时或退出后只接收原回执，不重送', async t=>{
  const {bridge,sent,reply}=await gateway(t), session=await auth(t);
  const first=bridge.call({op:'send'},session.verify);
  await frame();
  await session.logout();
  session.expire();
  reply({result:{txId:'original'}});
  assert.deepEqual(await first,{txId:'original'});
  assert.deepEqual(sent,[{op:'send'}]);
});
for (const cause of ['exit','eof','invalid']) {
  test('网关 '+cause+' 时停止监听并拒绝未决及排队请求，绝不重放', async t=>{
    const {bridge,sent,process}=await gateway(t);
    const events=[];
    watchGateway({close(){events.push('close');},closeAllConnections(){events.push('disconnect');}},
                 bridge,()=>events.push('failed'));
    const active=assert.rejects(bridge.call({op:'send'}),{code:503});
    const queued=assert.rejects(bridge.call({op:'transfer'}),{code:503});
    await frame();
    if (cause==='exit') process.emit('exit',1);
    else if (cause==='eof') process.stdout.end();
    else process.stdout.write('{bad json\n');
    await Promise.all([active,queued,bridge.failed]);
    await assert.rejects(bridge.call({op:'wallet'}),{code:503});
    assert.deepEqual(sent,[{op:'send'}]);
    assert.deepEqual(events,['failed','close','disconnect']);
  });
}
test('正常关闭不会误报网关崩溃',async t=>{
  const {bridge,process}=await gateway(t);
  let failed=false;
  bridge.failed.then(()=>{failed=true;});
  bridge.stop();
  process.emit('exit',0);
  await frame();
  assert.equal(failed,false);
});

test('真实子进程异常结束时宿主以非零状态自然退出，无需网络监听',()=>{
  const src=`
    import { spawn } from 'node:child_process';
    import { gatewayBridge, watchGateway } from ${JSON.stringify(new URL('../rc2/server.mjs',import.meta.url).href)};
    const child=spawn(process.execPath,['-e', 'console.log(JSON.stringify({ready:true})); process.stdin.once("data",()=>process.exit(2));']);
    const host=gatewayBridge(child);
    await host.ready;
    watchGateway({close(){},closeAllConnections(){}},host,()=>{process.exitCode=1;console.log('retired');});
    await host.call({op:'send'}).catch(()=>console.log('unknown'));
    await host.failed;
  `;
  const check=spawnSync(process.execPath,['--input-type=module','-e',src],{encoding:'utf8',timeout:10000});
  assert.equal(check.signal,null);
  assert.equal(check.status,1);
  assert.deepEqual(check.stdout.trim().split(/\s+/).sort(),['retired','unknown']);
});
