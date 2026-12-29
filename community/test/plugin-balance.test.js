import test from 'node:test';
import assert from 'node:assert/strict';
import { walletBuilds } from '../src/wallet-release.js';

const did = 'a'.repeat(64), address = 'xctesttwo:pve6cgvhvvhz60lfwqwkw9nzv89nrhrphgw6avhs0fw6quna4rx06yvtsahs7';
const balance = {network:'xctest2', did, address, height:3400, tip:'b'.repeat(64), available:10_000_000_000};

// Exercise the real session, dialog handlers and extension message envelope without a wallet or network.
async function fixture(t, {team = true, legacy = false, guest = false, hosted = false} = {}) {
  const requests = [], posts = [], controls = new Map(), labels = [{},{}], note = {};
  const modal = {
    dataset:{}, addEventListener() {}, setAttribute() {}, showModal() {},
    querySelector(key) {
      if (key === '[data-refresh-balance]' && !this.innerHTML.includes('data-refresh-balance')) return null;
      if (!controls.has(key)) controls.set(key,{});
      return controls.get(key);
    }
  };
  const state = {did:guest ? 'visitor' : did, chain:{plugin:true, team, isolated:!team, guest,
    height:3400, protocolBalance:'100000', walletAccount:team && !legacy && !guest ? address : undefined}};
  const mock = {state, modal, labels, note, requests, posts, reloads:0,
    reply:() => ({result:balance}), actions:() => requests.map(r => r.action)};
  const globals = {
    location:{protocol:hosted ? 'https:' : 'http:',
      origin:hosted ? 'https://market.example.org' : 'http://127.0.0.1:' + (team ? 4178 : 4179),
      reload() { mock.reloads++; }},
    document:{createElement:() => modal, addEventListener() {}, hidden:false,
      querySelector:key => key === '#community' ? {append(){}} : key === '[data-balance-note]' ? note : null,
      querySelectorAll:key => key === '[data-wallet-balance]' ? labels : []},
    self:globalThis, top:globalThis,
    chrome:{runtime:{async sendMessage(_, request) {
      requests.push(request);
      return {v:1, id:request.id, ok:true, ...await mock.reply(request)};
    }}},
    async fetch(path, opts) {
      posts.push({path, body:JSON.parse(opts.body)});
      if (path === '/api/plugin/connect')
        return Response.json({prompt:{id:'login', action:'signMessage', params:{purpose:'session'}}});
      return Response.json({did});
    }
  };
  for (const [key,value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(() => before ? Object.defineProperty(globalThis,key,before) : delete globalThis[key]);
  }
  const plugin = await import('../src/plugin-wallet.js?balance=' + crypto.randomUUID());
  if (hosted) plugin.configureSeedWallet({origin:location.origin,
    wallet:{...walletBuilds.team,sha256:'1'.repeat(64)},walletSync:{phase:'checking'}});
  return {...plugin, mock};
}

test('团队钱包自动读取已到账总额且不重复加协议收入，刷新市场保留余额，手动刷新同步更新两处', async t => {
  const {mock,useWallet,refreshBalance,showWallet} = await fixture(t);
  let now = 100_000;
  t.mock.method(Date,'now',() => now);
  const pending = Promise.withResolvers();
  mock.reply = () => pending.promise;
  useWallet(mock.state);
  const first = refreshBalance(true);
  assert.deepEqual(mock.actions(),['walletBalance']);
  assert.deepEqual(mock.requests[0].params,{});
  assert.equal(mock.state.chain.walletAvailable,null);
  pending.resolve({result:balance});
  await first;
  assert.equal(mock.state.chain.walletAvailable,'10000000000');
  assert.deepEqual(mock.labels.map(n => n.textContent),['可用 100 测试币','可用 100 测试币']);
  showWallet();
  assert.match(mock.modal.innerHTML,/data-wallet-balance>可用 100 测试币/);
  assert.doesNotMatch(mock.modal.innerHTML,/协议余额|协议可用余额/);
  const next = {...mock.state, chain:{...mock.state.chain, walletAvailable:null}};
  now += 9999;
  useWallet(next);
  assert.equal(next.chain.walletAvailable,'10000000000');
  assert.equal(mock.requests.length,1);
  mock.reply = () => ({result:{...balance, available:1}});
  now++;
  await refreshBalance();
  assert.equal(next.chain.walletAvailable,'1');
  assert.equal(mock.labels[0].textContent,'可用 0.00000001 测试币');
  mock.reply = () => ({result:{...balance, available:0}});
  const button = mock.modal.querySelector('[data-refresh-balance]');
  const manual = button.onclick();
  assert.equal(button.disabled,true);
  await manual;
  assert.equal(button.disabled,false);
  assert.deepEqual(mock.labels.map(n => n.textContent),['可用 0 测试币','可用 0 测试币']);
  assert.equal(mock.note.textContent,'');
  assert.deepEqual(mock.actions(),Array(3).fill('walletBalance'));
  assert.deepEqual(mock.posts,[]);
});

test('身份、网络、区块或金额不符及插件异常均不伪造零余额，恢复后清除提示', async t => {
  const {mock,useWallet,refreshBalance} = await fixture(t);
  useWallet(mock.state);
  await refreshBalance();
  const invalid = [{network:'mainnet'}, {address:'other'}, {did:'d'.repeat(64)}, {height:3399}, {height:3400.5},
    {tip:'0'.repeat(64)}, {tip:'invalid'}, {available:-1}, {available:'0'}, {available:null},
    {available:0.1}, {available:2_100_000_000_000_001}];
  for (const reply of [
    ...invalid.map(patch => () => ({result:{...balance,...patch}})),
    () => ({id:'wrong', result:balance}), () => { throw Error('offline'); },
    () => ({ok:false, error:{code:'BUSY'}})
  ]) {
    mock.reply = reply;
    await refreshBalance(true);
    assert.equal(mock.state.chain.walletAvailable,null);
    assert.deepEqual(mock.labels.map(n => n.textContent),['余额待核对','余额待核对']);
    assert.ok(mock.note.textContent);
  }
  assert.match(mock.note.textContent,/稍后会自动刷新/);
  mock.reply = () => ({result:{...balance, height:3401, available:2_100_000_000_000_000}});
  await refreshBalance(true);
  assert.equal(mock.labels[0].textContent,'可用 21000000 测试币');
  assert.equal(mock.note.textContent,'');
  assert.ok(mock.actions().every(a => a === 'walletBalance'));
});

test('后台页不发起查询，旧账户延迟返回的余额不能写入新账户', async t => {
  const {mock,useWallet,refreshBalance} = await fixture(t);
  document.hidden = true;
  useWallet(mock.state);
  await refreshBalance(true);
  assert.deepEqual(mock.requests,[]);
  document.hidden = false;
  const pending = Promise.withResolvers();
  mock.reply = () => pending.promise;
  const first = refreshBalance(true);
  const next = {...mock.state, chain:{...mock.state.chain, walletAccount:'other'}};
  useWallet(next);
  const updated = Promise.withResolvers();
  mock.reply = () => updated.promise;
  pending.resolve({result:balance});
  await first;
  assert.equal(next.chain.walletAvailable,null);
  assert.notEqual(mock.labels[0].textContent,'可用 100 测试币');
  assert.deepEqual(mock.actions(), ['walletBalance', 'walletBalance']);
  updated.resolve({result:{...balance,address:'other',available:10}});
  await refreshBalance(true);
  assert.equal(next.chain.walletAvailable,'10');
});

test('余额超时不弹签名，迟到回执不覆盖用户重新刷新的结果', async t => {
  const {mock,useWallet,refreshBalance} = await fixture(t);
  const pending = Promise.withResolvers();
  let rejectTimeout;
  t.mock.method(globalThis,'setTimeout',fn => { rejectTimeout = fn; });
  mock.reply = () => pending.promise;
  useWallet(mock.state);
  const first = refreshBalance();
  rejectTimeout();
  await first;
  assert.equal(mock.labels[0].textContent,'余额待核对');
  mock.reply = () => ({result:{...balance,available:7}});
  await refreshBalance(true);
  pending.resolve({result:balance});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mock.state.chain.walletAvailable,'7');
  assert.deepEqual(mock.actions(),['walletBalance','walletBalance']);
});

for (const [name,options,action] of [
  ['团队新会话',{},'fundOrder'], ['团队旧会话',{legacy:true},'signFunding'], ['隔离链',{team:false},'fundOrder']
]) test(name + '仅允许对应的备款指令，签名、退款和锁款不可混用', async t => {
  const {mock,useWallet,refreshBalance,showWallet,approve} = await fixture(t,options);
  useWallet(mock.state);
  await refreshBalance(true);
  showWallet();
  if (options.legacy || options.team === false) {
    assert.deepEqual(mock.requests,[]);
    assert.doesNotMatch(mock.modal.innerHTML,/data-refresh-balance|data-wallet-balance/);
    if (options.legacy) {
      assert.match(mock.modal.innerHTML,/下载新版插件/);
      assert.doesNotMatch(mock.modal.innerHTML,/协议可用余额/);
    } else assert.match(mock.modal.innerHTML,/协议可用余额 · 0\.001 测试币/);
  } else assert.deepEqual(mock.actions(),['walletBalance']);
  const start = mock.requests.length;
  const prompt = {id:'order', action, params:{order:'T'}};
  const wrong = action === 'fundOrder' ? 'signFunding' : 'fundOrder';
  for (const [request,actor,kind] of [
    [{...prompt,action:wrong},did,'lock'], [prompt,'other','lock'], [prompt,did,'refund'],
    [{...prompt,action:'signRefund'},did,'lock'], [{...prompt,action:'signLock'},did,'seal'],
    [{action:'signMessage',params:{purpose:'session'}},did,'seal']
  ]) await assert.rejects(approve(request,actor,kind),/请核对当前身份/);
  assert.equal(mock.requests.length,start);
  const pending = Promise.withResolvers();
  mock.reply = () => pending.promise;
  const approval = approve(prompt,did,'lock');
  await assert.rejects(approve(prompt,did,'lock'),/请核对当前身份/);
  await refreshBalance(true);
  assert.equal(mock.requests.length,start+1);
  pending.resolve({result:{approved:true}});
  assert.deepEqual(await approval,{id:'order',result:{approved:true}});
  for (const [action,kind] of [['signLock','lock'],['signRefund','refund'],['signMessage','seal']])
    await approve({...prompt,action},did,kind);
  assert.deepEqual(mock.actions().slice(start),[action,'signLock','signRefund','signMessage']);
  assert.deepEqual(mock.requests[start].params,prompt.params);
});

for (const [name,team,capability] of [
  ['团队新版',true,true], ['未声明',true,undefined], ['明确关闭',true,false],
  ['字符串',true,'true'], ['隔离链',false,true]
]) test('登录只转交团队钱包明确声明的订单备款能力 · ' + name, async t => {
  const {mock,useWallet,refreshBalance,showWallet,approve} = await fixture(t,{team,guest:true});
  const snapshot = {network:'xctest2',did,address,status:'active',walletFunding:true,
    publicKey:'public',refundPublicKey:'refund',height:balance.height,tip:balance.tip};
  mock.reply = ({action}) => action === 'connect'
    ? {result:{...snapshot,walletOrderFunding:true}, registrationFollow:capability !== undefined, walletOrderFunding:capability} : {result:{signature:'ok'}};
  useWallet(mock.state);
  await refreshBalance(true);
  await assert.rejects(approve({action:'fundOrder'},'visitor','lock'),/请核对当前身份/);
  showWallet();
  assert.doesNotMatch(mock.modal.innerHTML,/data-refresh-balance|data-wallet-balance/);
  await mock.modal.querySelector('[data-connect-now]').onclick();
  assert.equal(mock.reloads,1);
  assert.deepEqual(mock.actions(),['connect','signMessage','connect']);
  assert.deepEqual(mock.posts.map(p => p.path),['/api/plugin/connect','/api/plugin/authorize']);
  const expected = team && capability === true ? {...snapshot,walletOrderFunding:true} : snapshot;
  assert.deepEqual(mock.posts[0].body,{snapshot:expected});
});

test('待登记阶段不发送订单备款能力，错误的登录挑战不能代替登记请求', async t => {
  const {mock,useWallet,showWallet} = await fixture(t,{guest:true});
  const snapshot = {network:'xctest2',did:null,address,status:'unregistered',walletFunding:true};
  const registrationTxId = 'e'.repeat(64);
  mock.reply = ({action}) => action === 'connect'
    ? {result:snapshot,registrationFollow:true,walletOrderFunding:true}
    : {result:{address,did:null,phase:'ready',registrationTxId}};
  useWallet(mock.state);
  showWallet();
  await mock.modal.querySelector('[data-connect-now]').onclick();
  assert.deepEqual(mock.posts,[{path:'/api/plugin/connect',body:{snapshot:{...snapshot,registrationTxId}}}]);
  assert.deepEqual(mock.actions(),['connect','registrationStatus']);
  assert.equal(mock.reloads,0);
  assert.match(mock.modal.querySelector('[role=status]').textContent,/登记请求不符/);
});

for (const hosted of [true, false]) test((hosted ? 'HTTPS 站点' : '4178') + '钱包同步完成才允许授权，连接中断后只复查进度，不重复请求插件', async t => {
  const {mock,useWallet,showWallet} = await fixture(t,{guest:true,hosted});
  const {modal} = mock;
  const panel = modal.querySelector('[data-wallet-sync]'), bar = {}, label = {};
  panel.querySelector = key => key === 'progress' ? bar : label;
  modal.showModal = () => { modal.open = true; };
  const button = modal.querySelector('[data-connect-now]');
  const checks = [];
  let sync = {phase:'indexing',height:2048,target:4047};
  const frame = () => new Promise(resolve => setImmediate(resolve));
  t.mock.timers.enable({apis:['setTimeout']});
  t.mock.method(globalThis,'fetch',async (path,opts) => {
    checks.push([path,opts.method || 'GET',opts.credentials,opts.redirect,opts.cache]);
    return Response.json(hosted ? {walletSync:sync} : sync);
  });
  if (!hosted) mock.state.chain.walletSync = true;
  useWallet(mock.state);
  showWallet();
  await frame();
  assert.equal(button.disabled,true);
  assert.equal(bar.value,2048);
  assert.equal(bar.max,4047);
  assert.match(label.textContent,/2048 \/ 4047/);
  sync = {phase:'checking',height:4047,target:4047};
  t.mock.timers.tick(3000);
  await frame();
  assert.equal(button.disabled,true);
  assert.match(label.textContent,/核对交易和协议/);
  await button.onclick();
  assert.deepEqual(mock.actions(),[]);
  sync = {phase:'ready'};
  t.mock.timers.tick(3000);
  await frame();
  assert.equal(button.disabled,false);
  assert.equal(panel.hidden,true);
  sync = {phase:'unavailable'};
  mock.reply = () => ({ok:false,error:{code:'UNAVAILABLE'}});
  await button.onclick();
  await frame();
  assert.equal(button.disabled,true);
  assert.match(label.textContent,/自动检查/);
  sync = {phase:'ready'};
  t.mock.timers.tick(5000);
  await frame();
  assert.equal(button.disabled,false);
  assert.deepEqual(mock.actions(),['connect']);
  assert.deepEqual(checks,Array(5).fill([hosted ? '/api/seed-config' : '/api/wallet-sync','GET','omit','error','no-store']));
});

test('已有备款或锁款的订单不再唤起钱包备款', async t => {
  const {mock,useWallet,approve} = await fixture(t);
  useWallet(mock.state);
  for (const fields of [{fundingPending:true},{termsTxId:'a'.repeat(64)},{lockTxId:'b'.repeat(64)}]) {
    mock.state.trades = [{id:'T', ...fields}];
    await assert.rejects(approve({action:'fundOrder',params:{},id:'fund'},did,'lock','T'),/已停止重复备款/);
  }
  assert.equal(mock.actions().includes('fundOrder'),false);
});

test('锁款时换块提示回到原单，既不重放签字，也不重做备款', async t => {
  const {mock,useWallet,approve} = await fixture(t);
  useWallet(mock.state);
  mock.reply = () => ({ok:false,error:{code:'NETWORK',message:'网络已变更'}});
  await assert.rejects(approve({action:'signLock',params:{},id:'lock'},did,'lock'), /继续锁款.*勿重复备款/);
  assert.deepEqual(mock.actions().filter(a=>a!=='walletBalance'),['signLock']);
  assert.deepEqual(mock.posts,[]);
});

test('锁款网络校验失败后只读核对目标块，拒签和服务不可用不误报为换块', async t => {
  const {mock,useWallet,approve} = await fixture(t);
  useWallet(mock.state);
  const prompt = {action:'signLock',params:{payment:{block:3401}},id:'lock'};
  const reads = [];
  let tip;
  t.mock.method(globalThis,'fetch',async (path,opts) => {
    reads.push([path,opts.method || 'GET',opts.cache,opts.redirect,opts.body]);
    if (!tip) throw Error('offline');
    return Response.json(tip);
  });
  mock.reply = () => ({ok:false,error:{code:'NETWORK'}});
  for (const [snapshot,message] of [
    [{mode:'xctest2',height:3401}, /只在区块 #3401 有效，当前已到 #3401/],
    [{mode:'xctest2',height:3402}, /当前已到 #3402/],
    [{mode:'xctest2',height:3400}, /当前区块 #3400，目标区块 #3401/],
    [{mode:'isolated',height:3402}, /交易池状态。 请刷新/],
    [{mode:'xctest2',height:'3402'}, /交易池状态。 请刷新/],
    [null, /交易池状态。 请刷新/]
  ]) {
    tip = snapshot;
    await assert.rejects(approve(prompt,did,'lock'), {code:'NETWORK',message});
  }
  for (const code of ['DENIED','UNAVAILABLE']) {
    mock.reply = () => ({ok:false,error:{code,message:'原始提示'}});
    await assert.rejects(approve(prompt,did,'lock'), {code,message:'原始提示'});
  }
  assert.deepEqual(reads,Array(6).fill(['/api/chain-status','GET','no-store','error',undefined]));
  assert.deepEqual(mock.actions().filter(a=>a!=='walletBalance'),Array(8).fill('signLock'));
});
