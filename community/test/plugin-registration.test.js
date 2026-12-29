import test from 'node:test';
import assert from 'node:assert/strict';
import { walletBuilds } from '../src/wallet-release.js';

const did = 'a'.repeat(64), other = 'b'.repeat(64), fundingId = 'cd'.repeat(32);
const deposit = ['connect', 'registrationStatus', 'openRegistration'];
const proof = ['api.connect', 'signMessage', 'api.authorize.session'];
const registration = ['register', 'api.authorize.registration'];
const register = ['api.connect', ...registration];
const finish = ['registrationStatus', 'connect', ...proof, 'connect', 'reload'];
const proposal = {prompt:{id:'registration',action:'connect',params:{registration:{raw:'fixture'}}}};

// Only the modal and the two transport boundaries are simulated. Each timer is
// driven explicitly, including the race between closing the dialog and a reply.
async function market(t, {legacy = false, phase = 'empty', pending = false, ...overrides} = {}) {
  let now = 0, count = 0, challenge = 0;
  const timers = new Map(), listeners = {}, identifiers = new Set(), violations = [];
  const button = {}, status = {append(...children) { this.children = children; }};
  const modal = {
    dataset:{}, setAttribute() {}, remove() {},
    addEventListener(name, fn) { listeners[name] = fn; },
    querySelector(s) { return s === '[data-connect-now]' ? button : status; },
    showModal() { this.open = true; },
    close() { this.open = false; listeners.close(); }
  };
  const calls = [];
  const wallet = {network:'xctest2', address:'account', publicKey:'daily', refundPublicKey:'refund',
    status:pending ? 'pending' : 'unregistered', did:pending ? did : null};
  const state = {
    calls, wallet, modal, button, status, phase, address:wallet.address,
    registrationTxId:fundingId, ...overrides,
    click:() => button.onclick(),
    active(id = did) {
      state.phase = 'active';
      Object.assign(wallet, {status:'active',did:id});
    },
    stopped() {
      assert.equal(timers.size, 0);
      assert.equal(button.disabled, false);
    },
    tick(ms = 15000) {
      assert.deepEqual([...timers.values()].map(v => v.delay), [15000]);
      const [[id, timer]] = timers;
      timers.delete(id);
      now += ms;
      return timer.fn();
    }
  };
  // A caught transport exception must still fail the test if the request was unexpected.
  const checked = fn => async (...args) => {
    try { return await fn(...args); }
    catch (e) { violations.push(e); throw e; }
  };
  const sendMessage = checked(async (id, msg) => {
    assert.equal(id, walletBuilds.team.id);
    assert.equal(msg.network, 'xctest2');
    assert.equal(msg.v, 1);
    assert.ok(!identifiers.has(msg.id));
    identifiers.add(msg.id);
    const action = msg.params.registration ? 'register' : msg.action;
    calls.push(action);
    const ok = result => ({v:1,id:msg.id,ok:true,result});
    if (action === 'signMessage') {
      assert.deepEqual(msg.params, {purpose:'session',digest:String(challenge)});
      return ok({signature:'login-' + challenge});
    }
    if (action === 'register') {
      assert.equal(msg.action, 'connect');
      assert.deepEqual(msg.params, {registration:{raw:'fixture'}});
      return ok({signature:'registration'});
    }
    assert.deepEqual(msg.params, {});
    if (action === 'connect')
      return {...ok({...wallet}), ...(legacy ? {} : {registrationFollow:true})};
    if (action === 'openRegistration') return ok({opened:true});
    assert.equal(action, 'registrationStatus');
    assert.ok(!legacy);
    if (state.block) await state.block.promise;
    if (state.error) return {v:1,id:msg.id,ok:false,error:{code:state.error,message:'不可用'}};
    const result = {phase:state.phase,address:state.address,did:state.progressDid ?? wallet.did};
    if (state.phase === 'ready' && state.registrationTxId !== undefined)
      result.registrationTxId = state.registrationTxId;
    return ok(result);
  });
  const fetch = checked(async (path, options) => {
    assert.equal(options.method, 'POST');
    const body = JSON.parse(options.body);
    if (path === '/api/plugin/connect') {
      calls.push('api.connect');
      const direct = !legacy && wallet.status === 'unregistered';
      // Only a confirmed input may travel to the server. The registration
      // transaction's ID (the future DID) is distinct from this funding ID.
      assert.deepEqual(body, {snapshot:direct ? {...wallet,registrationTxId:fundingId} : wallet});
      if (state.forks > 0) {
        state.forks--;
        return Response.json({error:'钱包与社区链尖不同，请重新连接'}, {status:409});
      }
      if (direct) {
        assert.equal(state.phase, 'ready');
        if (state.missingDeposit)
          return Response.json({error:'原登记款暂不可用，请核对交易记录，勿重复转账。'}, {status:409});
        if (!state.unexpectedLogin) return Response.json(proposal);
      }
      challenge++;
      return Response.json({prompt:{id:'session-' + challenge,action:'signMessage',
        params:{purpose:'session',digest:String(challenge)}}});
    }
    if (path === '/api/plugin/logout') {
      calls.push('api.logout');
      assert.deepEqual(body, {});
      return Response.json({ok:true});
    }
    assert.equal(path, '/api/plugin/authorize');
    if (body.id === 'registration') {
      calls.push('api.authorize.registration');
      assert.deepEqual(body.result, {signature:'registration'});
      if (state.refuseRegistration)
        return Response.json({error:'钱包与社区链尖不同，请重新连接'}, {status:409});
      return Response.json({pending:true,txId:did});
    }
    calls.push('api.authorize.session');
    assert.deepEqual(body, {id:'session-' + challenge,result:{signature:'login-' + challenge}});
    if (state.refuseProof)
      return Response.json({error:'钱包与社区链尖不同，请重新连接'}, {status:409});
    if (wallet.status === 'active') {
      // Simulate replacement between session creation and final wallet recovery.
      if (state.afterApproval) Object.assign(wallet, state.afterApproval);
      return Response.json({did:wallet.did});
    }
    assert.ok(legacy, '未激活身份不得提前签登录证明');
    if (state.phase !== 'ready')
      return Response.json({registrationRequired:true,address:'xctesttwo:' + 'q'.repeat(61),amount:150000});
    return Response.json(proposal);
  });
  const mock = {
    self:globalThis, top:globalThis, chrome:{runtime:{sendMessage}}, fetch,
    location:{origin:'http://127.0.0.1:4178',reload() { calls.push('reload'); }},
    document:{hidden:false,addEventListener() {},createElement:tag => tag === 'dialog' ? modal : {},
      querySelector:s => s === '#community' ? {append() {}} : null},
    setTimeout(fn, delay) { timers.set(++count, {fn,delay}); return count; },
    clearTimeout(id) { timers.delete(id); }
  };
  for (const [k,v] of Object.entries(mock)) {
    const before = Object.getOwnPropertyDescriptor(globalThis,k);
    Object.defineProperty(globalThis,k,{value:v,configurable:true});
    t.after(() => before ? Object.defineProperty(globalThis,k,before) : delete globalThis[k]);
  }
  t.mock.method(Date, 'now', () => now);
  t.after(() => assert.deepEqual(violations, []));
  const {useWallet,showWallet} = await import('../src/plugin-wallet.js?registration=' + crypto.randomUUID());
  useWallet({did:'visitor',chain:{plugin:true,team:true,isolated:false,guest:true,height:3308}});
  showWallet();
  await state.click();
  return state;
}

test('空钱包直达领币，到账后只签一次登记，DID 确认后仅签一次登录', async t => {
  const m = await market(t);
  assert.deepEqual(m.calls, deposit);
  assert.equal(m.button.textContent, '检查进度');
  await m.tick();
  m.phase = 'incoming';
  await m.tick();
  assert.deepEqual(m.calls, [...deposit, 'registrationStatus', 'registrationStatus']);
  m.phase = 'ready';
  await m.tick();
  assert.match(m.status.textContent, new RegExp(did));
  const sent = [...deposit, 'registrationStatus', 'registrationStatus', 'registrationStatus', 'connect', ...register];
  assert.deepEqual(m.calls, sent);
  // Even a stale index reporting the original coin as available must not replay registration.
  await m.tick();
  m.phase = 'pending';
  await m.tick();
  assert.deepEqual(m.calls, [...sent, 'registrationStatus', 'registrationStatus']);
  m.active();
  await m.tick();
  assert.deepEqual(m.calls, [...sent, 'registrationStatus', 'registrationStatus', ...finish]);
  assert.deepEqual(m.calls.filter(c => ['register', 'signMessage'].includes(c)), ['register', 'signMessage']);
  m.stopped();
});

test('初次连接发现本人登记款，直接签登记并等待确认，不弹预登录', async t => {
  const m = await market(t, {phase:'ready'});
  assert.deepEqual(m.calls, ['connect', 'registrationStatus', ...register]);
  assert.match(m.status.textContent, new RegExp(did));
  m.active();
  await m.tick();
  assert.deepEqual(m.calls, ['connect', 'registrationStatus', ...register, ...finish]);
  m.stopped();
});

for (const [name, registrationTxId] of [
  ['缺失', undefined], ['全零', '0'.repeat(64)], ['过短', fundingId.slice(1)],
  ['过长', fundingId + '0'], ['含大写', fundingId.toUpperCase()],
  ['不是十六进制', 'g'.repeat(64)], ['是数组', [fundingId]]
]) {
  test('ready 登记款交易号' + name + '时拒绝续办', async t => {
    const m = await market(t, {phase:'ready', registrationTxId});
    assert.deepEqual(m.calls, ['connect', 'registrationStatus']);
    assert.match(m.status.textContent, /登记|核对/);
    m.stopped();
  });
}

test('等待时到账通知缺交易号，不请求签名或重新转账', async t => {
  const m = await market(t);
  m.phase = 'ready';
  m.registrationTxId = undefined;
  await m.tick();
  assert.deepEqual(m.calls, [...deposit, 'registrationStatus']);
  m.stopped();
});

test('ready 带有非空 DID 时停止，不跳过登记或发起登录', async t => {
  const m = await market(t, {phase:'ready',progressDid:did});
  assert.deepEqual(m.calls, ['connect', 'registrationStatus']);
  m.stopped();
});

test('未激活的新钱包收到意外登录提案，拒绝提前签名', async t => {
  const m = await market(t, {phase:'ready',unexpectedLogin:true});
  assert.deepEqual(m.calls, ['connect', 'registrationStatus', 'api.connect']);
  assert.match(m.status.textContent, /登记/);
  m.stopped();
});

test('已提交的登记仅查进度，DID 匹配才发起登录签名', async t => {
  const m = await market(t, {pending:true,phase:'pending'});
  assert.deepEqual(m.calls, ['connect']);
  await m.tick();
  m.active();
  await m.tick();
  assert.deepEqual(m.calls, ['connect', 'registrationStatus', ...finish]);
  m.stopped();
});

test('登记确认后 DID 与原交易号不符，停止续办且不签名', async t => {
  const m = await market(t, {phase:'ready'});
  m.active(other);
  await m.tick();
  assert.deepEqual(m.calls, ['connect', 'registrationStatus', ...register, 'registrationStatus']);
  assert.match(m.status.textContent, /交易号不一致/);
  m.stopped();
});

for (const phase of ['pending', 'active']) {
  test('轮询中首次看到的登记交易号不得在 ' + phase + ' 阶段被替换', async t => {
    const m = await market(t, {phase:'incoming'});
    m.phase = 'pending';
    m.progressDid = did;
    await m.tick();
    assert.match(m.status.textContent, new RegExp(did));
    m.progressDid = other;
    if (phase === 'active') m.active(other);
    await m.tick();
    assert.match(m.status.textContent, /交易号不一致/);
    assert.deepEqual(m.calls, ['connect', 'registrationStatus', 'registrationStatus', 'registrationStatus']);
    m.stopped();
  });
}

test('拒绝格式错误的待确认交易号，避免错误绑定', async t => {
  const m = await market(t);
  m.phase = 'pending';
  m.progressDid = 'invalid';
  await m.tick();
  assert.match(m.status.textContent, /变化/);
  assert.deepEqual(m.calls, [...deposit, 'registrationStatus']);
  m.stopped();
});

for (const key of ['address', 'publicKey', 'refundPublicKey', 'did']) {
  test('登录授权后 ' + key + ' 改变，撤销会话且不重签', async t => {
    const m = await market(t, {pending:true});
    m.active();
    // The replacement DID agrees with both final responses, but not with the
    // identity that the user actually signed for.
    m.afterApproval = {[key]:other};
    await m.tick();
    assert.deepEqual(m.calls, ['connect', 'registrationStatus', 'connect', ...proof, 'connect', 'api.logout']);
    assert.match(m.status.textContent, /身份已变化/);
    m.stopped();
  });
}

test('签名前链尖变化只重查一次，成功后仅登记一次', async t => {
  const m = await market(t, {phase:'incoming'});
  m.phase = 'ready';
  m.forks = 1;
  await m.tick();
  assert.deepEqual(m.calls, ['connect', 'registrationStatus', 'registrationStatus',
    'connect', 'api.connect', 'connect', ...register]);
  m.modal.close();
  m.stopped();
});

test('签名前连续两次链尖变化停止，不重试第三次', async t => {
  const m = await market(t);
  m.phase = 'ready';
  m.forks = 2;
  await m.tick();
  assert.deepEqual(m.calls, [...deposit, 'registrationStatus', 'connect', 'api.connect', 'connect', 'api.connect']);
  assert.match(m.status.textContent, /链尖不同/);
  m.stopped();
});

test('签登记后授权接口返回相同链尖错误也不重放签名', async t => {
  const m = await market(t);
  m.phase = 'ready';
  m.refuseRegistration = true;
  await m.tick();
  assert.deepEqual(m.calls, [...deposit, 'registrationStatus', 'connect', ...register]);
  assert.match(m.status.textContent, /链尖不同/);
  m.stopped();
});

test('激活后登录授权接口报错，不重放签名或重复登记', async t => {
  const m = await market(t, {pending:true});
  m.active();
  m.refuseProof = true;
  await m.tick();
  assert.deepEqual(m.calls, ['connect', 'registrationStatus', 'connect', ...proof]);
  assert.match(m.status.textContent, /链尖不同/);
  m.stopped();
});

test('到账后登记接口找不到原登记款，不再引导二次转账', async t => {
  const m = await market(t);
  m.phase = 'ready';
  m.missingDeposit = true;
  await m.tick();
  assert.deepEqual(m.calls, [...deposit, 'registrationStatus', 'connect', 'api.connect']);
  assert.match(m.status.textContent, /勿重复转账/);
  m.stopped();
});

test('进度查询的钱包地址变化立即停止', async t => {
  const m = await market(t);
  m.phase = 'ready';
  m.address = 'changed';
  await m.tick();
  assert.deepEqual(m.calls, [...deposit, 'registrationStatus']);
  assert.match(m.status.textContent, /变化/);
  m.stopped();
});

for (const key of ['address', 'publicKey', 'refundPublicKey']) {
  test('到账后重新连接发现 ' + key + ' 变化，不再签名', async t => {
    const m = await market(t, {phase:'incoming'});
    m.phase = 'ready';
    m.wallet[key] = 'changed';
    await m.tick();
    assert.deepEqual(m.calls, ['connect', 'registrationStatus', 'registrationStatus', 'connect']);
    assert.match(m.status.textContent, /变化/);
    m.stopped();
  });
}

test('确认时进度与重新连接返回不同 DID，不建立会话', async t => {
  const m = await market(t, {pending:true});
  m.active(other);
  m.progressDid = did;
  await m.tick();
  assert.deepEqual(m.calls, ['connect', 'registrationStatus', 'connect']);
  assert.match(m.status.textContent, /变化/);
  m.stopped();
});

test('关闭弹窗后即使在途查询返回到账也不再唤起插件', async t => {
  const m = await market(t);
  m.phase = 'ready';
  m.block = Promise.withResolvers();
  const checking = m.tick();
  assert.equal(m.button.disabled, true);
  await m.click();
  m.modal.close();
  m.block.resolve();
  await checking;
  assert.deepEqual(m.calls, [...deposit, 'registrationStatus']);
  m.stopped();
});

test('手动检查和自动检查不并发，短暂故障只重查进度', async t => {
  const m = await market(t);
  for (const code of ['NETWORK','BUSY','UNAVAILABLE']) {
    m.error = code;
    await m.tick();
  }
  m.error = null;
  m.phase = 'ready';
  m.block = Promise.withResolvers();
  const manual = m.click();
  await m.click();
  m.block.resolve();
  await manual;
  assert.deepEqual(m.calls, [...deposit, ...Array(4).fill('registrationStatus'), 'connect', ...register]);
  m.modal.close();
  m.stopped();
});

test('页面隐藏不弹签名，十分钟后停止轮询', async t => {
  const m = await market(t);
  m.phase = 'ready';
  document.hidden = true;
  await m.tick();
  document.hidden = false;
  await m.tick(585000);
  assert.deepEqual(m.calls, deposit);
  assert.match(m.status.textContent, /停止自动检查/);
  m.stopped();
});

test('已有多笔登记款，仅提示核对，不再打开钱包或签名', async t => {
  const m = await market(t, {phase:'duplicate'});
  assert.deepEqual(m.calls, ['connect', 'registrationStatus']);
  assert.match(m.status.textContent, /多笔登记款/);
  m.stopped();
});

test('旧版钱包保留签名后引导手动重连，不调用新版进度接口', async t => {
  const m = await market(t, {legacy:true});
  assert.deepEqual(m.calls, ['connect', ...proof, 'openRegistration']);
  assert.equal(m.button.textContent, '确认后重新连接');
  m.stopped();
  m.active();
  await m.click();
  assert.deepEqual(m.calls, ['connect', ...proof, 'openRegistration', 'connect', ...proof, 'connect', 'reload']);
  m.stopped();
});

test('旧版钱包已有登记款，仍按原协议依次签登录证明和登记', async t => {
  const m = await market(t, {legacy:true,phase:'ready'});
  assert.deepEqual(m.calls, ['connect', ...proof, ...registration]);
  assert.equal(m.button.textContent, '确认后重新连接');
  m.stopped();
});
