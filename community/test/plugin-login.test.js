import test from 'node:test';
import assert from 'node:assert/strict';

// Exercise the real modal's click handler with a controlled wallet and session.
async function login(t, mode) {
  const calls = [], status = {}, button = {};
  let signedIn = false, loaded = false;
  const modal = {
    dataset:{}, addEventListener() {}, setAttribute() {}, showModal() {},
    querySelector(selector) { return selector === '[data-connect-now]' ? button : status; }
  };
  const did = 'a'.repeat(64);
  const mock = {
    location:{origin:'http://127.0.0.1:4178',reload() { loaded = true; }},
    document:{createElement:() => modal, addEventListener() {},
      querySelector:s => s === '#community' ? {append(){}} : null},
    self:globalThis, top:globalThis,
    chrome:{runtime:{async sendMessage(_, {action,id,params}) {
      calls.push('wallet.' + action);
      const ok = result => ({v:1,id,ok:true,result});
      const unavailable = {v:1,id,ok:false,error:{code:'UNAVAILABLE',message:'请先查原交易'}};
      if (action === 'signMessage') {
        assert.equal(params.purpose,'session');
        return mode === 'early' ? unavailable : ok({});
      }
      assert.equal(action,'connect');
      if (mode === 'pending') return ok({network:'xctest2',did:null,status:'pending'});
      if (signedIn && ['offline','logout-error'].includes(mode)) return unavailable;
      if (signedIn && mode === 'tip') return {v:1,id,ok:false,error:{code:'NETWORK',message:'区块已变化'}};
      return ok({network:'xctest2',did,address:signedIn && mode === 'mismatch' ? 'other' : 'original'});
    }}},
    async fetch(path, opts) {
      assert.equal(opts.method,'POST');
      assert.ok(path.startsWith('/api/plugin/'));
      const action = path.split('/').pop();
      calls.push(action);
      if (action === 'connect') return Response.json({prompt:{action:'signMessage',id:'login',params:{purpose:'session'}}});
      if (action === 'authorize') { signedIn = true; return Response.json({did}); }
      assert.equal(action,'logout');
      if (mode === 'logout-error') throw Error('offline');
      signedIn = false;
      return Response.json({ok:true});
    }
  };
  for (const [k,v] of Object.entries(mock)) {
    const before = Object.getOwnPropertyDescriptor(globalThis,k);
    Object.defineProperty(globalThis,k,{value:v,configurable:true});
    t.after(() => before ? Object.defineProperty(globalThis,k,before) : delete globalThis[k]);
  }
  const {useWallet,showWallet} = await import('../src/plugin-wallet.js?' + mode);
  useWallet({did:'visitor',chain:{plugin:true,team:true,isolated:false,guest:true,height:3308}});
  showWallet();
  await button.onclick();
  assert.equal(button.disabled,false);
  return {signedIn,loaded,calls,message:status.textContent};
}
const sequence = ['wallet.connect','connect','wallet.signMessage','authorize','wallet.connect'];

test('待确认身份只提示等待，不重复申请登记、签名或建立会话',async t => {
  const result = await login(t,'pending');
  assert.ok(!result.signedIn && !result.loaded);
  assert.deepEqual(result.calls,['wallet.connect']);
  assert.match(result.message,/无需再次领币或登记/);
});

test('登录复核通过才刷新市场并保留会话',async t => {
  const result = await login(t,'ok');
  assert.ok(result.signedIn && result.loaded);
  assert.deepEqual(result.calls,sequence);
});
for (const [mode, message] of [['offline',/核实登录/],['tip',/区块已变化/],['mismatch',/身份已变化/]]) {
  test('登录末次复核失败时注销会话且不重放签名 ' + mode,async t => {
    const result = await login(t,mode);
    assert.ok(!result.signedIn && !result.loaded);
    assert.deepEqual(result.calls,[...sequence,'logout']);
    assert.match(result.message,message);
  });
}
test('登录签名服务中断时不提示付款或重放请求',async t => {
  const result = await login(t,'early');
  assert.ok(!result.signedIn && !result.loaded);
  assert.deepEqual(result.calls,sequence.slice(0,3));
  assert.match(result.message,/核实登录/);
  assert.doesNotMatch(result.message,/交易/);
});
test('注销失败时明确提醒检查会话',async t => {
  const result = await login(t,'logout-error');
  assert.ok(!result.loaded && result.signedIn);
  assert.deepEqual(result.calls,[...sequence,'logout']);
  assert.match(result.message,/无法确认会话已断开/);
});
