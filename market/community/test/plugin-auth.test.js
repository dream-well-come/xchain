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
