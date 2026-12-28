// In-memory HTTP requests and child pipes only. No browser, listener or wallet.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Server } from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { setImmediate as frame } from 'node:timers/promises';
import { startWalletBridge } from '../rc2/wallet-bridge.mjs';
import { pluginAuth } from '../rc2/plugin-auth.mjs';

const env = {WEB3AI_PLUGIN:'team',PORT:'4178',XCHAIN_PYTHON:'/runtime/wallet-python/bin/python',
  WEB3AI_LITE_HOME:'/private/team-test',WEB3AI_TEAM_ADAPTER:'/private/adapter'};
const origin = 'chrome-extension://bpapooifejpapdoniekijamckafeijom';
const host = '127.0.0.1:4178';
const hash = 'a'.repeat(64);
const addr = 'xctesttwo:yv4lcyh7k73amq37v0mpqrjzn2h7remm6em9jxy6z40k8gsquetesf6yxw8ul';
const account = 'xctesttwo:pve6cgvhvvhz60lfwqwkw9nzv89nrhrphgw6avhs0fw6quna4rx06yvtsahs7';
const wallet = '/v1/wallet/' + encodeURIComponent(addr);

function request(path = '/v1/status', {method = 'GET', body = '{}', headers = {}, extra = {}} = {}) {
  const data = Buffer.from(body);
  const h = {host,'x-web3ai-wallet':'2.2',...(method === 'POST' ?
    {origin,'content-type':'application/json','content-length':String(data.length)} : {}),...headers};
  const req = Object.assign(Readable.from(method === 'POST' ? [data] : []),{
    socket:{remoteAddress:'127.0.0.1'},url:'/api/extension'+path,method,headers:h,
    headersDistinct:Object.fromEntries(Object.entries(h).map(([k,v]) => [k,[v]])),...extra
  });
  const res = Object.assign(new EventEmitter(),{
    headers:{},
    setHeader(k,v) { this.headers[k.toLowerCase()] = v; },
    writeHead(n) { this.status = n; return this; },
    end(s) { this.writableEnded = true; this.body = s && JSON.parse(s); }
  });
  return {req,res};
}

function fixture(t, warm = true) {
  const child = Object.assign(new EventEmitter(),{
    stdin:new PassThrough(),stdout:new PassThrough(),signals:[],
    kill(signal) { this.signals.push(signal); this.signalCode=signal; this.emit('exit',null,signal); }
  });
  const calls = [], sent = [];
  const bridge = startWalletBridge({env,launch(...args) { calls.push(args); return child; }});
  t.after(() => bridge.close());
  child.stdin.on('data',chunk => sent.push(JSON.parse(chunk)));
  const row = value => child.stdout.write(JSON.stringify(value)+'\n');
  if (warm) row({ready:true});
  const run = (...args) => {
    const {req,res} = request(...args);
    bridge.handle(req,res);
    return res;
  };
  return {child,calls,bridge,sent,row,run};
}

test('仅在独立团队模式启动，钱包预热不阻塞市场，不提前发送交易', t => {
  for (const change of [{WEB3AI_PLUGIN:'isolated'},{WEB3AI_PLUGIN:''},{PORT:'4179'},
      {PORT:'4197'},{WALLET_ISOLATED:'1'},{WEB3AI_TEAM:'1'}]) {
    assert.equal(startWalletBridge({env:{...env,...change},launch:assert.fail}),null);
  }
  const {calls,sent,run,row,bridge,child} = fixture(t,false);
  assert.equal(calls.length,1);
  const [python,args,settings] = calls[0];
  assert.equal(python,env.XCHAIN_PYTHON);
  assert.equal(args[0],'-IBu');
  assert.match(args[1],/\/scripts\/team\/lite_bridge\.py$/);
  assert.equal(args[2],'--progress');
  assert.deepEqual(settings.env,env);
  assert.deepEqual(bridge.status(),{phase:'starting'});
  const response = run();
  assert.equal(response.status,503);
  assert.equal(response.headers['retry-after'],'3');
  assert.match(response.body.detail,/正在同步/);
  assert.equal(run('/v1/broadcast',{method:'POST'}).status,503);
  row({ready:true});
  assert.deepEqual(bridge.status(),{phase:'ready'});
  assert.equal(sent.length,0);
  bridge.close();
  bridge.close();
  assert.equal(run().status,503);
  assert.deepEqual(child.signals,['SIGTERM']);
});

test('预热分批进度可拆行、合并和回退，追上链高仍要等待最终核验', t => {
  const {bridge,child,run,sent} = fixture(t,false);
  child.stdout.write('{"height":0,"target":4047}\n{"height":12');
  assert.deepEqual(bridge.status(),{phase:'indexing',height:0,target:4047});
  child.stdout.write('8,"target":4047}\n{"height":4047,"target":4047}\n');
  assert.deepEqual(bridge.status(),{phase:'checking',height:4047,target:4047});
  assert.equal(run('/v1/broadcast',{method:'POST'}).status,503);
  child.stdout.write('{"height":4045,"target":4048}\n');
  assert.deepEqual(bridge.status(),{phase:'indexing',height:4045,target:4048});
  child.stdout.write('{"height":4048,"target":4048}\n{"ready":true}\n');
  assert.deepEqual(bridge.status(),{phase:'ready'});
  assert.deepEqual(sent,[]);
  child.emit('exit',1);
  assert.deepEqual(bridge.status(),{phase:'unavailable'});
});

test('进度帧仅限启动期有效且不允许附带其他数据', t => {
  for (const bad of [{height:1,target:2072},{height:2074,target:2073},{height:-1,target:2073},
      {height:0.5,target:2073},{height:0,target:'2073'},{height:0,target:2073,other:'private'}]) {
    const {bridge,row,child} = fixture(t,false);
    row(bad);
    assert.deepEqual(bridge.status(),{phase:'unavailable'});
    assert.deepEqual(child.signals,['SIGTERM']);
  }
  for (const text of [' '.repeat(129),'{"ready":true}\n{}']) {
    const {child} = fixture(t,false);
    child.stdout.write(text);
    assert.deepEqual(child.signals,['SIGTERM']);
  }
  const {run,row} = fixture(t);
  const res = run();
  row({height:0,target:2073});
  assert.equal(res.status,503);
});

test('启动失败不抛出市场异常，冷却后只由新查询恢复原环境，旧交易不重发', t => {
  let now = 0;
  t.mock.method(performance,'now',() => now);
  const config = {...env}, calls = [];
  const child = Object.assign(new EventEmitter(),{
    stdin:new PassThrough(),stdout:new PassThrough(),kill() {}
  });
  const sent = [];
  child.stdin.on('data',chunk => sent.push(JSON.parse(chunk)));
  const bridge = startWalletBridge({env:config,launch(...args) {
    calls.push(args);
    if (calls.length === 1) throw Error('unavailable');
    return child;
  }});
  t.after(() => bridge.close());
  const invoke = (...args) => {
    const {req,res} = request(...args);
    bridge.handle(req,res);
    return res;
  };
  assert.equal(invoke().status,503);
  config.PORT = '4179';
  config.WEB3AI_PLUGIN = 'isolated';
  now = 16000;
  assert.equal(invoke('/v1/broadcast',{method:'POST'}).status,503);
  assert.equal(calls.length,1);
  assert.deepEqual(bridge.status(),{phase:'starting'});
  assert.equal(calls.length,2);
  assert.equal(invoke().status,503);
  assert.equal(calls.length,2);
  assert.deepEqual(calls[1][2].env,env);
  child.stdout.write('{"ready":true}\n');
  const ok = invoke();
  child.stdout.write('{"status":200,"body":{"height":2074}}\n');
  assert.equal(ok.status,200);
  assert.deepEqual(sent,[{method:'GET',path:'/v1/status',body:null}]);
});

test('启动阶段超时和错误握手仅停止钱包，拒绝新支付', t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const slow = fixture(t,false), invalid = fixture(t,false);
  invalid.row({ready:true,other:'unknown'});
  t.mock.timers.tick(900000);
  for (const {child,run,sent} of [slow,invalid]) {
    assert.deepEqual(child.signals,['SIGTERM']);
    assert.equal(run('/v1/broadcast',{method:'POST'}).status,503);
    assert.deepEqual(sent,[]);
  }
});

async function serverFactory(t) {
  t.mock.method(Server.prototype,'listen',function () { return this; });
  const old = process.env.PORT;
  process.env.PORT = '4178';
  try { return (await import('../demo/server.js?wallet-test')).serveDemo; }
  finally { if (old === undefined) delete process.env.PORT; else process.env.PORT = old; }
}

test('本机团队市场只向同源网页开放只读启动进度，既不调用插件也不泄露账户', async t => {
  const {bridge,sent,row} = fixture(t,false);
  const serveDemo = await serverFactory(t);
  const plugin = pluginAuth(assert.fail,4178,'team');
  const server = serveDemo({plugin,extension:bridge,forRequest:() => ({
    read:() => ({chain:{team:true,plugin:true,guest:true},listings:[]})
  })});
  async function read(url,headers={},method='GET') {
    const {req,res} = request('',{method,headers:{'sec-fetch-site':'same-origin',origin:'http://'+host,...headers}});
    delete req.headers['x-web3ai-wallet'];
    req.url = url;
    await server.listeners('request')[0](req,res);
    return res;
  }
  const path = '/api/wallet-sync';
  assert.equal((await read('/api/community')).body.chain.walletSync,true);
  assert.deepEqual((await read(path)).body,{phase:'starting'});
  row({height:384,target:4047});
  const progress = await read(path);
  assert.deepEqual(progress.body,{phase:'indexing',height:384,target:4047});
  assert.equal(progress.headers['cache-control'],'no-store');
  assert.equal(progress.headers['access-control-allow-origin'],undefined);
  for (const h of [{host:'localhost:4178'},{origin:'http://127.0.0.1:4179'},{'x-demo-did':hash},
      {'sec-fetch-site':'same-site'},{'sec-fetch-site':'cross-site'}]) {
    assert.equal((await read(path,h)).status,403);
  }
  assert.equal((await read(path,{},'POST')).status,401);
  assert.equal((await read(path+'?address='+addr)).status,401);
  row({ready:true});
  assert.deepEqual((await read(path)).body,{phase:'ready'});
  assert.deepEqual(sent,[]);
});

test('扩展接口先独立检查，其他环境和网页仍不能访问，完全不监听实际端口', async t => {
  const {bridge,sent,row} = fixture(t);
  const serveDemo = await serverFactory(t);
  const host = {plugin:{mode:'team',guard:assert.fail},extension:bridge};
  for (const [demo,status] of [[host,200],[{...host,plugin:{mode:'isolated'}},404],[{},404]]) {
    const server = serveDemo(demo);
    assert.equal(server.listening,false);
    const {req,res} = request('/v1/status',{headers:{origin}});
    await server.listeners('request')[0](req,res);
    if (status === 200) row({status,body:{height:2073}});
    assert.equal(res.status,status);
    assert.equal(res.headers['access-control-allow-origin'],undefined);
  }
  assert.deepEqual(sent,[{method:'GET',path:'/v1/status',body:null}]);
});

test('拒绝网页、其他扩展、同站请求、重复头、转发信息及含登录凭据的请求', t => {
  const {run,sent} = fixture(t);
  for (const headers of [{host:'localhost:4178'},{host:'127.0.0.1:4179'},
      {'x-web3ai-wallet':undefined},{'x-web3ai-wallet':'2.1'},{origin:'null'},
      {origin:'http://'+host},{origin:'chrome-extension://pcnmfgknapokdcdgdciikipbpceecjhh'},
      {referer:'http://'+host+'/'},{'sec-fetch-site':'same-origin'},{'sec-fetch-site':'same-site'},
      {'sec-fetch-dest':'document'},{'sec-fetch-mode':'navigate'},{cookie:'s=test'},
      {forwarded:'for=127.0.0.1'},{'x-forwarded-host':host},{'x-forwarded-for':'127.0.0.1'},
      {'x-real-ip':'127.0.0.1'},{'cf-connecting-ip':'127.0.0.1'},{'x-demo-did':hash},
      {authorization:'Bearer test'},{'transfer-encoding':'chunked'},{'content-encoding':'gzip'}]) {
    assert.equal(run(undefined,{headers}).status,403);
  }
  for (const extra of [{socket:{remoteAddress:'192.0.2.1'}},{headersDistinct:{host:[host,host]}}]) {
    assert.equal(run(undefined,{extra}).status,403);
  }
  assert.equal(run('/v1/broadcast',{method:'POST',headers:{origin:undefined}}).status,403);
  assert.equal(run('/v1/status',{method:'OPTIONS'}).status,405);
  assert.equal(sent.length,0);
});

test('只允许指定查询和普通币交易，保留组合查询、原始 JSON 和限流回执', async t => {
  const {run,sent,row} = fixture(t);
  const query = new URLSearchParams({account,daily:hash});
  const paths = ['/v1/status','/v1/tx/'+hash,wallet,wallet+'?'+query,
    wallet+'?daily='+hash+'&account='+account,'/v1/wallet/'+account];
  for (const path of paths) {
    const res = run(path,{headers:{'sec-fetch-site':'none','sec-fetch-mode':'cors','sec-fetch-dest':'empty'}});
    assert.deepEqual(sent.at(-1),{method:'GET',path,body:null});
    row({status:200,body:{height:2074}});
    assert.deepEqual(res.body,{height:2074});
  }
  for (const path of ['/v1/protocol/check','/v1/preflight','/v1/broadcast']) {
    // Duplicate fields must remain visible to the Python validator.
    const body = '{ "raw":"00",\n "raw":"ff" }';
    const res = run(path,{method:'POST',body});
    await frame();
    assert.deepEqual(sent.at(-1),{method:'POST',path,body});
    row({status:429,body:{detail:'busy'},retryAfter:'10'});
    assert.equal(res.status,429);
    assert.equal(res.headers['retry-after'],'10');
  }
  assert.equal(sent.length,paths.length + 3);
});

test('拒绝路径混淆、重复查询、错误方法、非 JSON 和超限请求，不传入 Python', async t => {
  const {run,sent} = fixture(t);
  for (const path of ['/v1/status?','/v1/status?target=x','/v1/tx/'+hash+'a','/v1/tx/short',
      '/v1/wallet/'+addr+'/../status',wallet+'?daily='+hash,wallet+'?account='+account+'&account='+account,
      wallet+'?account='+account+'&extra=x',wallet.replace('%3A','%253A'),'/v1/preflight',
      '/v1/status#x','//example.test/v1/status','/v1/../v1/status','/v1/protocol/check']) {
    assert.equal(run(path).status,404,path);
  }
  for (const path of ['/v1/status','/v1/broadcast?a','/v1/protocol/broadcast','/v1/protocol/preflight',
      '/api/community','/v1/tx/'+hash,'/rpc','/v1/broadcast/']) {
    assert.equal(run(path,{method:'POST'}).status,404);
  }
  const submit = options => run('/v1/preflight',{method:'POST',...options});
  assert.equal(submit({headers:{'content-type':'text/plain'}}).status,415);
  assert.equal(submit({headers:{'content-length':'200129'}}).status,413);
  assert.equal(run(undefined,{headers:{'content-length':'1'}}).status,400);
  const bad = ['null','[]','{',Buffer.from([0x7b,0xff,0x7d])].map(body => submit({body}));
  bad.push(submit({headers:{'content-length':'8'}}));
  await frame();
  assert.ok(bad.every(res => res.status === 400));
  assert.equal(sent.length,0);
});

test('限队列、断开后取消尚未下发的交易，响应拆包后仍与请求一一对应', async t => {
  const {child,sent,run,row} = fixture(t);
  const first = run();
  const cancel = run('/v1/broadcast',{method:'POST'});
  await frame();
  const queued = Array.from({length:10}, () => run('/v1/tx/'+hash));
  assert.equal(run().status,429);
  cancel.destroyed = true;
  cancel.emit('close');
  child.stdout.write('{"status":200,"body":{"height":');
  assert.equal(sent.length,1);
  child.stdout.write('2074}}\n');
  assert.equal(first.body.height,2074);
  for (const [i,res] of queued.entries()) {
    assert.equal(sent.length,i+2);
    row({status:200,body:{i}});
    assert.equal(res.body.i,i);
  }
  assert.ok(sent.every(job => job.method === 'GET'));
});

for (const [method,path] of [['GET','/v1/status'],['POST','/v1/protocol/check']]) {
  test(path+' 超时保留连接和队列上限，丢弃迟到结果后按序继续', async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    const {child,calls,sent,run,row} = fixture(t);
    const slow = run(path,{method});
    await frame();
    t.mock.timers.tick(11499);
    assert.equal(slow.status,undefined);
    t.mock.timers.tick(1);
    assert.equal(slow.status,504);
    assert.equal(slow.body.code,'UNAVAILABLE');
    assert.match(slow.body.detail,/查询超时/);
    const queued = Array.from({length:11}, () => run('/v1/tx/'+hash));
    assert.equal(run().status,429);
    child.stdout.write('{"status":200,"body":{"height":');
    assert.equal(sent.length,1);
    child.stdout.write('2074}}\n');
    assert.equal(slow.status,504);
    assert.equal(sent.length,2);
    for (const [i,res] of queued.entries()) {
      assert.equal(res.status,undefined);
      row({status:200,body:{i}});
      assert.deepEqual(res.body,{i});
    }
    t.mock.timers.tick(60000);
    assert.equal(sent.length,12);
    assert.equal(sent.filter(job => job.path === path).length,1);
    assert.equal(calls.length,1);
    assert.deepEqual(child.signals,[]);
  });
}

test('慢查询期间已超时的排队查询和广播均不会下发，新广播只处理一次', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {child,sent,run,row} = fixture(t);
  const slow = run();
  const expired = run('/v1/broadcast',{method:'POST',body:'{"raw":"00"}'});
  const queued = run('/v1/protocol/check',{method:'POST'});
  await frame();
  t.mock.timers.tick(11500);
  assert.equal(slow.status,504);
  assert.equal(queued.status,504);
  assert.equal(expired.status,503);
  const current = run('/v1/broadcast',{method:'POST',body:'{"raw":"ff"}'});
  await frame();
  assert.equal(sent.length,1);
  row({status:429,body:{detail:'busy'},retryAfter:'1'});
  assert.equal(slow.headers['retry-after'],undefined);
  assert.equal(current.status,undefined);
  assert.equal(sent.length,2);
  assert.equal(sent[1].body,'{"raw":"ff"}');
  row({status:200,body:{txid:hash}});
  assert.deepEqual(current.body,{txid:hash});
  t.mock.timers.tick(60000);
  assert.equal(sent.length,2);
  assert.deepEqual(child.signals,[]);
});

test('定时器尚未执行也拒绝过期读结果和排队交易', async t => {
  let now = 0;
  t.mock.method(performance,'now',() => now);
  const {child,sent,run,row} = fixture(t);
  const slow = run();
  const stale = run('/v1/broadcast',{method:'POST'});
  await frame();
  now = 11501;
  const next = run();
  row({status:200,body:{height:2074}});
  assert.equal(slow.status,504);
  assert.equal(stale.status,503);
  assert.equal(next.status,undefined);
  row({status:200,body:{height:2075}});
  assert.deepEqual(next.body,{height:2075});
  assert.deepEqual(sent.map(v => v.method),['GET','GET']);
  assert.deepEqual(child.signals,[]);
});

test('迟到的无效响应仍会停止钱包并取消未下发交易', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {child,sent,run} = fixture(t);
  const slow = run();
  t.mock.timers.tick(11500);
  const waiting = run('/v1/broadcast',{method:'POST'});
  await frame();
  child.stdout.write('{"status":200,"body":{}}\n{}\n');
  assert.equal(slow.status,504);
  assert.equal(waiting.status,503);
  assert.deepEqual(child.signals,['SIGTERM']);
  assert.equal(sent.length,1);
});

test('只读核对满一分钟无响应则停止钱包，取消尚未发出的广播', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {child,sent,run,calls} = fixture(t);
  const slow = run('/v1/protocol/check',{method:'POST'});
  await frame();
  t.mock.timers.tick(59999);
  assert.equal(slow.status,504);
  assert.deepEqual(child.signals,[]);
  const waiting = run('/v1/broadcast',{method:'POST'});
  await frame();
  t.mock.timers.tick(1);
  assert.deepEqual(child.signals,['SIGTERM']);
  assert.equal(slow.status,504);
  assert.equal(waiting.status,503);
  assert.equal(run('/v1/broadcast',{method:'POST'}).status,503);
  assert.equal(sent.length,1);
  assert.equal(calls.length,1);
});

test('交易预检超时仍中止整个请求流，不自动继续广播', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {child,sent,run} = fixture(t);
  const preflight = run('/v1/preflight',{method:'POST'});
  const waiting = run('/v1/broadcast',{method:'POST'});
  await frame();
  t.mock.timers.tick(11500);
  assert.equal(preflight.status,503);
  assert.equal(waiting.status,503);
  assert.equal(sent.length,1);
  assert.equal(sent[0].path,'/v1/preflight');
  assert.deepEqual(child.signals,['SIGTERM']);
});

for (const cause of ['exit','timeout','invalid','unsolicited','header']) {
  test('钱包子进程 '+cause+' 使本次请求及队列失效，不重放广播', async t => {
    if (cause === 'timeout') t.mock.timers.enable({apis:['setTimeout']});
    const {child,sent,calls,run,row} = fixture(t);
    const active = run('/v1/broadcast',{method:'POST',body:'{"raw":"00"}'});
    await frame();
    const next = run();
    if (cause === 'exit') child.emit('exit',1);
    if (cause === 'timeout') t.mock.timers.tick(11500);
    if (cause === 'invalid') child.stdout.write('not json\n');
    if (cause === 'unsolicited') child.stdout.write('{"status":200,"body":{}}\n{}\n');
    if (cause === 'header') row({status:429,body:{},retryAfter:'1\r\nSet-Cookie:test'});
    assert.equal(active.status,503);
    assert.equal(next.status,503);
    assert.equal(run('/v1/broadcast',{method:'POST'}).status,503);
    assert.equal(sent.length,1);
    assert.equal(calls.length,1);
  });
}
