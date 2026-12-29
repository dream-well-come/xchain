import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as next } from 'node:timers/promises';
import { Readable } from 'node:stream';
import { chatBody, createChat } from '../demo/chat.js';
import { declineChat, openChat } from '../src/chat-wire.js';

const sdp = ['v=0', 'o=- 12 2 IN IP4 127.0.0.1', 's=-', 't=0 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
  'a=fingerprint:sha-256 ' + Array(32).fill('AB').join(':'), 'a=setup:actpass',
  'a=mid:0', 'a=sctp-port:5000', ''].join('\r\n');
const a = 'a'.repeat(64), b = 'b'.repeat(64), c = 'c'.repeat(64);
const guest = 'visitor';
const uuid = () => crypto.randomUUID();
function fixture() {
  let clock = 0, grants = 0;
  const chat = createChat({now:() => clock, relayOnly:true, ice:() => [{urls:'turns:example.org',username:String(++grants)}]});
  const identities = [a,b,c].map(did => ({did,status:'active'}));
  const tabs = {[a]:uuid(),[b]:uuid(),[c]:uuid()};
  function send(actor, type, id, extra = {}, session = actor) {
    const data = {actor,peer:actor === a ? b : a,tab:tabs[actor],type,...(id && {id}),...extra};
    return chat.exchange(actor,data,session,() => ({did:actor,identities,chain:{identityStatus:'active'}}));
  }
  return {chat, send, identities, grants:() => grants, advance:ms => { clock += ms; }};
}

test('私聊信令要求同源 JSON POST 和有限大小', async () => {
  const origin = 'https://community.example';
  const run = (headers={},text='{}',method='POST') => chatBody(Object.assign(Readable.from([Buffer.from(text)]),
    {headers:{'content-type':'application/json',origin,...headers},method}),origin);
  assert.deepEqual(await run(),{});
  await assert.rejects(run({origin:''}),{code:403});
  await assert.rejects(run({},'{}','GET'),{code:405});
  await assert.rejects(run({'content-type':'text/plain'}),{code:415});
  await assert.rejects(run({},'中'.repeat(12000)),{code:413});
  await assert.rejects(run({},'{'),{code:400});
});

test('无需订单，拒绝访客、自邀、无效身份、会话冒用和额外字段', async () => {
  const {chat,send,identities} = fixture();
  await assert.rejects(send(guest,'invite',null,{tab:uuid()}),{code:403});
  await assert.rejects(send(a,'invite',null,{actor:b}),{code:403});
  await assert.rejects(send(a,'invite',null,{peer:a}));
  await assert.rejects(send(a,'invite',null,{text:'消息不能交给服务器'}));
  identities[1].status = 'pending';
  await assert.rejects(send(a,'invite'),{code:403});
  identities[1].status = 'active';
  const {id} = await send(a,'invite');
  assert.deepEqual(chat.invites(a),[]);
  assert.deepEqual(chat.invites(c),[]);
  assert.deepEqual(chat.invites(b),[{id,peer:a}]);
  await assert.rejects(send(a,'invite'),{code:409});
  await assert.rejects(send(a,'close',id,{tab:uuid()}),{code:403});
  await assert.rejects(send(a,'poll',id,{},'other-login'),{code:403});
  await assert.rejects(send(c,'accept',id),{code:403});
  await assert.rejects(send(b,'poll',id),{code:403});
  await assert.rejects(send(a,'accept',id),{code:409});
  await send(b,'decline',id);
  await assert.rejects(send(a,'poll',id),{code:410});
  assert.deepEqual(chat.invites(b),[]);
});

test('仅互相同意后分发限时中继和一次性 SDP，拒绝媒体、越权应答与覆盖', async () => {
  const {chat,send,grants,advance} = fixture();
  const {id} = await send(a,'invite');
  assert.deepEqual(await send(a,'poll',id),{id});
  await assert.rejects(send(a,'offer',id,{sdp}));
  assert.equal(grants(),0);
  const accept = await send(b,'accept',id);
  assert.equal(accept.relayOnly,true);
  assert.equal(accept.initiator,false);
  assert.deepEqual(chat.invites(b),[]);
  assert.equal((await send(a,'poll',id)).initiator,true);
  assert.equal(grants(),2);
  await assert.rejects(send(b,'accept',id,{tab:uuid()}));
  await assert.rejects(send(b,'decline',id));
  await assert.rejects(send(b,'offer',id,{sdp}));
  await assert.rejects(send(a,'offer',id,{sdp:sdp+'m=audio 9 UDP/TLS/RTP/SAVPF 96\r\n'}));
  await send(a,'offer',id,{sdp});
  await assert.rejects(send(a,'offer',id,{sdp}));
  await assert.rejects(send(b,'answer',id,{sdp}));
  assert.equal((await send(b,'poll',id)).sdp,sdp);
  assert.equal((await send(b,'poll',id)).sdp,undefined);
  await send(b,'answer',id,{sdp});
  assert.equal((await send(a,'poll',id)).sdp,sdp);
  assert.equal((await send(a,'poll',id)).sdp,undefined);
  assert.equal(grants(),2);
  for (let i = 0; i < 2; i++) {
    advance(50000);
    await send(b,'poll',id);
    await send(a,'poll',id);
  }
  advance(50000);
  await send(a,'poll',id);
  advance(40000);
  await assert.rejects(send(a,'poll',id),{code:410});
});

test('双方互邀只产生一间会话，过期、旧关闭、频繁重试与旧邀请隔离', async () => {
  const {chat,send,advance} = fixture();
  const [x,y] = await Promise.all([send(a,'invite'),send(b,'invite')]);
  assert.equal(x.id,y.id);
  assert.equal(y.initiator,false);
  advance(90000);
  await assert.rejects(send(a,'poll',x.id),{code:410});
  const {id} = await send(a,'invite');
  assert.deepEqual(await send(a,'close',x.id),{});
  assert.deepEqual(chat.invites(b),[{id,peer:a}]);
  advance(60000);
  assert.deepEqual(chat.invites(b),[]);
  await assert.rejects(send(b,'accept',id),{code:410});
  for (let i = 0; i < 8; i++) await send(a,'close',(await send(a,'invite')).id);
  await assert.rejects(send(a,'invite'),{code:429});
  advance(60000);
  assert.ok((await send(a,'invite')).id);
});

test('每方待处理的邀请数量有上限，拒绝与过期后及时释放', async () => {
  const {chat,send,identities,advance} = fixture();
  const others = Array.from({length:9},(_,i) => i.toString().repeat(64));
  identities.push(...others.map(did => ({did,status:'active'})));
  const invite = actor => send(actor,'invite',null,{tab:uuid(),peer:a});
  for (const actor of others.slice(0,8)) await invite(actor);
  await assert.rejects(invite(others[8]),{code:429});
  const [{id,peer}] = chat.invites(a);
  await send(a,'decline',id,{peer});
  await invite(others[8]);
  assert.equal(chat.invites(a).length,8);
  advance(60000);
  assert.deepEqual(chat.invites(a),[]);
  for (const peer of others.slice(0,3)) await send(a,'invite',null,{peer});
  await assert.rejects(send(a,'invite'),{code:429});
});

test('已接通的多条私聊不占待邀配额，单独退出只释放本条连接', async () => {
  const {send,identities,advance} = fixture();
  const others = Array.from({length:9},(_,i) => i.toString().repeat(64));
  identities.push(...others.map(did => ({did,status:'active'})));
  const ids = [];
  for (const peer of others.slice(0,8)) {
    const {id} = await send(a,'invite',null,{peer});
    await send(peer,'accept',id,{tab:uuid(),peer:a});
    ids.push(id);
  }
  advance(61000);
  const {id} = await send(a,'invite',null,{peer:others[8]});
  const join = () => send(others[8],'accept',id,{tab:uuid(),peer:a});
  await assert.rejects(join(),{code:429});
  await send(a,'close',ids[0],{peer:others[0]});
  assert.equal((await join()).id,id);
  for (let i=1;i<ids.length;i++) assert.equal((await send(a,'poll',ids[i],{peer:others[i]})).id,ids[i]);
});

test('关闭尚未收到回包的邀请，仍清理服务器会话并且只通知一次', async () => {
  const original = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = class {};
  try {
    const requests = [], reasons = [], id = uuid();
    const pending = Promise.withResolvers();
    const post = async data => { requests.push(data); return pending.promise; };
    const client = openChat({actor:a,peer:b,post,onState:() => {},onClose:r => reasons.push(r)});
    await next();
    client.close();
    client.close();
    pending.resolve({id});
    await next();
    assert.deepEqual(reasons,['已退出私聊']);
    assert.deepEqual(requests.map(r => r.type),['invite','close']);
    assert.equal(requests[1].id,id);
    await declineChat({actor:b,peer:a,inviteId:id,post});
    assert.equal(requests[2].type,'decline');
    await assert.rejects(client.send('已结束'));
  } finally { globalThis.RTCPeerConnection = original; }
});

async function connected(t, onMessage) {
  const wire = [], signaling = [], closed = [], states = [], id = uuid();
  const original = globalThis.RTCPeerConnection;
  const channel = { ordered:true, label:'ds-chat-v1', readyState:'open',
    send(raw) { wire.push(JSON.parse(raw)); }, close() { this.readyState = 'closed'; } };
  globalThis.RTCPeerConnection = class {
    constructor(options) { assert.equal(options.iceTransportPolicy,'relay'); }
    createDataChannel(name) { assert.equal(name,channel.label); return channel; }
    async setLocalDescription() { this.localDescription = {sdp}; this.iceGatheringState = 'complete'; }
    close() {}
  };
  const client = openChat({actor:a,peer:b,post:async data => {
    signaling.push(data);
    return {id,initiator:true,iceServers:[],relayOnly:true};
  },onState:s => states.push(s),onMessage,onClose:r => closed.push(r)});
  t.after(() => { client.close(); globalThis.RTCPeerConnection = original; });
  await next();
  assert.deepEqual(states,['waiting','connecting','open']);
  assert.equal(client.id,id);
  return {client, wire, signaling, closed, receive:frame => channel.onmessage({data:JSON.stringify(frame)})};
}

test('文字仅走 DataChannel，成功收存后才回执，区分未确认、退出和重复帧', async t => {
  const wait = Promise.withResolvers();
  const messages = [];
  const {client,wire,signaling,closed,receive} = await connected(t,async (...values) => {
    messages.push(values);
    await wait.promise;
  });
  await assert.rejects(client.send('  '));
  await assert.rejects(client.send('a'.repeat(2001)));
  const ack = client.send('机密正文');
  const {id} = wire[0];
  assert.deepEqual(wire,[{type:'text',id,seq:1,text:'机密正文'}]);
  receive({type:'ack',id});
  assert.equal(await ack,id);
  const text = {type:'text',id:uuid(),seq:1,text:'<img> 原样文字'};
  receive(text);
  await next();
  assert.deepEqual(messages,[[text.text,text.id]]);
  assert.equal(wire.length,1);
  wait.resolve();
  await next();
  assert.deepEqual(wire[1],{type:'ack',id:text.id});
  const unacked = client.send('机密正文');
  receive({...text,seq:2});
  await assert.rejects(unacked,/未收到/);
  assert.equal(closed.length,1);
  assert.equal(signaling.at(-1).type,'close');
  assert.doesNotMatch(JSON.stringify(signaling),/机密正文|原样文字|ack/);
});

test('本地记录写入失败不回执，丢弃已排队的后续消息', async t => {
  let writes = 0;
  const {receive,wire,closed} = await connected(t,() => { writes++; throw Error('存储不可用'); });
  for (const seq of [1,2]) receive({type:'text',id:uuid(),seq,text:'消息'});
  await next();
  assert.equal(writes,1);
  assert.deepEqual(wire,[]);
  assert.equal(closed.length,1);
});

test('允许边界长度，限制待确认数量，未知回执不产生已送达状态', async t => {
  const {client,receive,wire,closed} = await connected(t,assert.fail);
  const pending = Promise.allSettled(Array.from({length:8},() => client.send('测'.repeat(2000))));
  await assert.rejects(client.send('下一条'),/等待对方/);
  assert.equal(wire.length,8);
  receive({type:'ack',id:uuid()});
  assert.ok((await pending).every(job => job.status === 'rejected'));
  assert.equal(closed.length,1);
});

async function chatRoute(t) {
  const {Server} = await import('node:http');
  const {pluginAuth} = await import('../rc2/plugin-auth.mjs');
  const port = process.env.PORT;
  process.env.PORT = '4179';
  const {serveDemo} = await import('../demo/server.js?chat-test');
  if (port === undefined) delete process.env.PORT; else process.env.PORT = port;
  const plugin = pluginAuth(async ({action,data},check) => {
    check?.();
    return action === 'connect' ? {prompt:{id:'test'}} : {did:data.did};
  },4179);
  t.after(() => plugin.close());
  t.mock.method(Server.prototype,'listen',function() { return this; });
  let reads = 0;
  const server = serveDemo({plugin,forRequest(headers) {
    const did = plugin.requireDid(headers);
    return {did,read() {
      reads++;
      return {did,identities:[a,b,c].map(did => ({did,status:'active'})),listings:[],
        chain:{identityStatus:'active',guest:did === guest}};
    }};
  }});
  const host = '127.0.0.1:4179', origin = 'http://'+host;
  const request = (cookie, data, url = data ? '/api/chat' : '/api/community') => new Promise(resolve => {
    const req = Object.assign(Readable.from(data ? [Buffer.from(JSON.stringify(data))] : []),{
      method:data ? 'POST':'GET',url,headers:{host,origin,cookie,'content-type':'application/json'}
    });
    server.emit('request',req,{
      status:200,
      setHeader(k,v) { if (k === 'Set-Cookie') this.cookie = v.split(';')[0]; },
      writeHead(status) { this.status = status; return this; },
      end(raw) { resolve({status:this.status,cookie:this.cookie,body:raw && JSON.parse(raw)}); }
    });
  });
  async function login(did) {
    const {cookie} = await request('',{},'/api/plugin/connect');
    const signed = await request(cookie,{id:'test',did},'/api/plugin/authorize');
    assert.equal(signed.status,200);
    return signed.cookie;
  }
  return {login,request,reads:() => reads};
}

test('经插件授权路由，访客不可发起，只有接收方能看到邀请，撤销和同 DID 重登不复用会话', async t => {
  const {login,request,reads} = await chatRoute(t);
  const alice = await login(a), bob = await login(b);
  const invite = {type:'invite',actor:a,peer:b,tab:uuid()};
  assert.equal((await request('',invite)).status,401);
  assert.equal((await request(bob,invite)).status,403);
  const {id} = (await request(alice,invite)).body;
  assert.ok(id);
  assert.equal((await request('')).body.chatInvites,undefined);
  assert.deepEqual((await request(alice)).body.chatInvites,[]);
  assert.deepEqual((await request(bob)).body.chatInvites,[{id,peer:a}]);
  const accept = {type:'accept',id,actor:b,peer:a,tab:uuid()};
  assert.equal((await request(bob,accept)).status,200);
  const poll = {...invite,type:'poll',id};
  const previous = reads();
  assert.equal((await request(alice,poll)).status,200);
  assert.equal(reads(),previous);
  assert.equal((await request(alice,{},'/api/plugin/logout')).status,200);
  assert.equal((await request(alice,poll)).status,401);
  const again = await login(a);
  assert.equal((await request(again,poll)).status,410);
  const next = await request(again,invite);
  assert.equal(next.status,200);
  assert.notEqual(next.body.id,id);
  assert.equal((await request(bob,{...accept,type:'close'})).status,200);
  assert.deepEqual((await request(bob)).body.chatInvites,[{id:next.body.id,peer:a}]);
});


test('邀请未接听就登出，另一设备的私聊不受影响，本人可以立即重邀', async t => {
  const {login,request} = await chatRoute(t);
  const one = await login(a), two = await login(a), bob = await login(b), carol = await login(c);
  const invite = {type:'invite',actor:a,peer:b,tab:uuid()};
  const {id} = (await request(one,invite)).body;
  const other = (await request(two,{...invite,peer:c})).body.id;
  const reply = {type:'accept',actor:c,peer:a,tab:uuid(),id:other};
  assert.equal((await request(carol,reply)).status,200);
  assert.equal((await request(one,{...invite,id:other,peer:c,type:'close'})).status,403);
  assert.equal((await request(one,{},'/api/plugin/logout')).status,200);
  assert.deepEqual((await request(bob)).body.chatInvites,[]);
  assert.equal((await request(bob,{type:'accept',actor:b,peer:a,tab:uuid(),id})).status,410);
  const again = await request(await login(a),invite);
  assert.equal(again.status,200);
  assert.notEqual(again.body.id,id);
  assert.equal((await request(two,{...invite,id:other,peer:c,type:'poll'})).status,200);
  assert.equal((await request(carol,{...reply,type:'poll'})).status,200);
});

test('接听方登录刚到期，即使没有退出或再发请求，仍可重登并反向邀请', async t => {
  let now = 1_800_000_000_000;
  t.mock.method(Date,'now',() => now);
  const {login,request} = await chatRoute(t);
  const bob = await login(b);
  now += 3_599_999;
  const alice = await login(a);
  const invite = {type:'invite',actor:a,peer:b,tab:uuid()};
  const {id} = (await request(alice,invite)).body;
  const accept = {type:'accept',actor:b,peer:a,tab:uuid(),id};
  assert.equal((await request(bob,accept)).status,200);
  assert.equal((await request(alice,invite)).status,409);
  now++;
  const reverse = await request(await login(b),{type:'invite',actor:b,peer:a,tab:uuid()});
  assert.equal(reverse.status,200);
  assert.notEqual(reverse.body.id,id);
  assert.equal((await request(bob,{...accept,type:'poll'})).status,401);
  assert.equal((await request(alice,{...invite,id,type:'poll'})).status,410);
  assert.deepEqual((await request(alice)).body.chatInvites,[{id:reverse.body.id,peer:b}]);
});

test('发起人到期时对端不能继续接听或轮询，仍有效的同身份设备能立即重邀', async t => {
  let now = 1_800_000_000_000;
  t.mock.method(Date,'now',() => now);
  const {login,request} = await chatRoute(t);
  const alice = await login(a);
  now += 3_599_999;
  const two = await login(a), bob = await login(b), carol = await login(c);
  const invite = {type:'invite',actor:a,peer:b,tab:uuid()};
  const {id} = (await request(alice,invite)).body;
  const accept = {type:'accept',actor:b,peer:a,tab:uuid(),id};
  assert.equal((await request(bob,accept)).status,200);
  assert.equal((await request(alice,{...invite,peer:c})).status,200);
  assert.equal((await request(carol)).body.chatInvites.length,1);
  now++;
  assert.equal((await request(bob,{...accept,type:'poll'})).status,410);
  assert.deepEqual((await request(carol)).body.chatInvites,[]);
  assert.equal((await request(two,invite)).status,200);
});

test('等待身份快照时退出登录，迟到的结果不能新建邀请', async () => {
  const chat = createChat(), session = {expired:false}, waiting = Promise.withResolvers();
  const invite = chat.exchange(a,{type:'invite',actor:a,peer:b,tab:uuid()},session,() => waiting.promise);
  session.expired = true;
  waiting.resolve({did:a,identities:[{did:a},{did:b}]});
  await assert.rejects(invite,{code:401});
  assert.deepEqual(chat.invites(b),[]);
});
