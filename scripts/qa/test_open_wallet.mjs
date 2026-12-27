// node --test scripts/qa/test_open_wallet.mjs
// No browser profile, RPC, wallet secrets, real signatures or broadcasts.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {createTeamWallet} from '../../wallet/integration/client.mjs';

const sha = data => createHash('sha256').update(data).digest();
const key = JSON.parse(readFileSync(new URL('../../wallet/extension-keys.json', import.meta.url))).team;
const extensionId = Array.from(sha(Buffer.from(key, 'base64')).toString('hex').slice(0, 32),
  n => 'abcdefghijklmnop'[parseInt(n, 16)]).join('');
const network = 'xctest2';
const did = 'ed'.repeat(32), digest = 'ab'.repeat(32), termsHash = '5b'.repeat(32);
const zero = '00'.repeat(32);
const pubs = ['11','22','33','44'].map(pair => '01' + pair.repeat(1312));
const account = {keys:pubs.slice(0, 3).map(p => sha(Buffer.from(p, 'hex')).toString('hex')), delay:1440};
// SDK P2SH32 account for the synthetic public keys above.
const address = 'xctesttwo:pwn7larl59jydgrmcxywzcgevjy3hfrcydchxx7xdm3yv784nacw73h2xdtx3';
const destination = 'a7eff47fa16446a07bc188e1611964891ba4782371731bc66ee24678f59f70ef';
const block = {network, did, address, height:3000, tip:'7d'.repeat(32)};
const snapshot = {...block, status:'active', walletFunding:true, account,
  publicKey:pubs[0], refundPublicKey:pubs[3]};
const balance = {...block, available:100_000_000};
const login = {publicKey:pubs[0], signature:'ee'.repeat(2420)};
const maxMoney = 21_000_000 * 100_000_000;
const txId = raw => sha(sha(Buffer.from(raw, 'hex'))).reverse().toString('hex');
function funding(amount, change = '', target = destination) {
  const value = Buffer.alloc(8);
  value.writeBigUInt64LE(BigInt(amount));
  const input = 'bb'.repeat(32) + '00000000fd9c0e' + 'aa'.repeat(3740) + 'ffffffff';
  const raw = '0200000001' + input + (change ? '03' : '02') + value.toString('hex') +
    '23aa20' + target + '87' + change + '00000000000000002a6a285843414901200000' +
    termsHash + '00000000';
  return {raw, txid:txId(raw)};
}
function fixture(t, origin = 'https://community.example') {
  const calls = [];
  const api = {calls, reply: r => r};
  const win = globalThis.window = {
    origin, location:new URL(origin), isSecureContext:true,
    document:{visibilityState:'visible', hasFocus:() => true},
    navigator:{userActivation:{isActive:true}},
    chrome:{runtime:{async sendMessage(id, request) {
      calls.push({...structuredClone(request), extension:id});
      const {action, params} = request;
      const result = {connect:snapshot, walletBalance:balance, signMessage:login}[action] ??
        funding(params.amount);
      const response = {v:1, id:request.id, ok:true, result:structuredClone(result)};
      if (action === 'connect') Object.assign(response, {registrationFollow:true, walletOrderFunding:true});
      return api.reply(response, request);
    }}}
  };
  win.top = win;
  api.win = win;
  t.after(() => { delete globalThis.window; });
  t.mock.method(globalThis, 'fetch', () => assert.fail('client must not access HTTP or RPC'));
  return api;
}
const denied = (fn, code = 'MISMATCH') => assert.rejects(fn, {code});

test('fixed team ID and network, aggregate only, session only, no automatic submission', async t => {
  const f = fixture(t);
  const client = createTeamWallet();
  const connected = await client.connect();
  assert.deepEqual(connected, {...snapshot, walletOrderFunding:true});
  assert.throws(() => { connected.account.keys[0] = digest; }, TypeError);
  assert.throws(() => { connected.did = digest; }, TypeError);
  f.win.navigator.userActivation.isActive = false;
  assert.deepEqual(await client.balance(), balance);
  assert.deepEqual(await client.signLogin(digest), login);
  assert.deepEqual(await client.fundOrder(300000, termsHash), funding(300000));
  assert.equal(new Set(f.calls.map(c => c.id)).size, 4);
  for (const c of f.calls) {
    assert.deepEqual(Object.keys(c).sort(), ['action','extension','id','network','params','v']);
    assert.match(c.id, /^[a-f0-9]{32}$/);
    assert.equal(c.extension, extensionId);
    assert.equal(c.network, network);
    assert.equal(c.v, 1);
  }
  assert.deepEqual(f.calls.map(c => [c.action,c.params]), [
    ['connect', {}], ['walletBalance', {}], ['signMessage', {purpose:'session', digest}],
    ['fundOrder', {amount:300000, termsHash}]
  ]);
});

test('only a secure top-level origin, visible focused user gesture and fixed configuration', async t => {
  const f = fixture(t, 'http://127.0.0.1:4178');
  assert.throws(() => createTeamWallet({extensionId}), {code:'INVALID'});
  const client = createTeamWallet();
  const w = f.win;
  w.top = {};
  await denied(client.connect, 'ORIGIN');
  w.top = w;
  w.isSecureContext = false;
  await denied(client.connect, 'ORIGIN');
  w.isSecureContext = true;
  w.origin = 'null';
  await denied(client.connect, 'ORIGIN');
  w.location = new URL(w.origin = 'http://127.0.0.1:4179');
  await denied(client.connect, 'ORIGIN');
  w.location = new URL(w.origin = 'http://community.example');
  await denied(client.connect, 'ORIGIN');
  w.location = new URL(w.origin = 'http://127.0.0.1:4178');
  w.document.visibilityState = 'hidden';
  await denied(client.connect, 'DENIED');
  w.document.visibilityState = 'visible';
  w.document.hasFocus = () => false;
  await denied(client.connect, 'DENIED');
  w.document.hasFocus = () => true;
  w.navigator.userActivation.isActive = false;
  await denied(client.connect, 'DENIED');
  assert.equal(f.calls.length, 0);
  w.navigator.userActivation.isActive = true;
  await client.connect();
  w.top = {};
  await denied(client.balance, 'ORIGIN');
  await denied(() => client.signLogin(digest), 'ORIGIN');
  await denied(() => client.fundOrder(300000, termsHash), 'ORIGIN');
  assert.equal(f.calls.length, 1);
});

test('no implicit authorization, reconnect, fallback, or signature retry', async t => {
  const f = fixture(t);
  const client = createTeamWallet();
  const loginRequest = () => client.signLogin(digest);
  const order = () => client.fundOrder(300000, termsHash);
  for (const fn of [client.balance, loginRequest, order]) await denied(fn, 'DENIED');
  assert.equal(f.calls.length, 0);
  await client.connect();
  for (const code of ['DENIED','BUSY','WAITING','EXPIRED','NETWORK','BALANCE','REPLAY']) {
    f.reply = r => ({v:1, id:r.id, ok:false, error:{code,message:'refused'}});
    for (const fn of [client.balance, loginRequest, order]) {
      const count = f.calls.length;
      await denied(fn, code);
      assert.equal(f.calls.length, count + 1);
    }
  }
  f.reply = () => { throw Error('closed channel'); };
  const count = f.calls.length;
  await denied(order, 'UNAVAILABLE');
  await denied(client.connect, 'UNAVAILABLE');
  await denied(client.balance, 'DENIED');
  assert.equal(f.calls.length, count + 2);
});

test('only strict top-level walletOrderFunding=true authorizes the new methods', async t => {
  const f = fixture(t);
  const client = createTeamWallet();
  for (const flag of [false, undefined, 1, 'true', {}]) {
    f.reply = r => ({...r, walletOrderFunding:flag});
    assert.equal((await client.connect()).walletOrderFunding, false);
    await denied(client.balance, 'UNSUPPORTED');
    await denied(() => client.fundOrder(300000, termsHash), 'UNSUPPORTED');
  }
  assert.deepEqual(await client.signLogin(digest), login);
  f.reply = r => ({...r, walletOrderFunding:false, result:{...snapshot, walletOrderFunding:true}});
  await denied(client.connect);
  assert.ok(f.calls.every(c => ['connect','signMessage'].includes(c.action)));
});

test('invalid envelopes, network, status, DID, keys or address cannot establish a session', async t => {
  const f = fixture(t);
  const client = createTeamWallet();
  for (const patch of [{id:'stale'}, {v:2}, {ok:1}, {ok:false}, {result:null}]) {
    f.reply = r => ({...r, ...patch});
    await denied(client.connect);
  }
  for (const patch of [{network:'main'}, {height:2072}, {tip:zero}]) {
    f.reply = r => ({...r, result:{...r.result, ...patch}});
    await denied(client.connect, 'NETWORK');
  }
  for (const patch of [{did:null}, {did:zero}, {status:'unregistered'}, {status:'pending'}]) {
    f.reply = r => ({...r, result:{...r.result, ...patch}});
    await denied(client.connect, 'IDENTITY');
  }
  for (const patch of [{walletFunding:1}, {address:address.slice(0,-1)+'q'}, {address:'xctesttwo:q'},
    {publicKey:pubs[2]}, {refundPublicKey:pubs[0]}, {account:{...account, delay:719}},
    {account:{...account, keys:[digest, digest, digest]}}]) {
    f.reply = r => ({...r, result:{...r.result, ...patch}});
    await denied(client.connect);
  }
  await denied(client.balance, 'DENIED');
});

test('aggregate must belong to the connected DID, account and network and contain no ledger', async t => {
  const f = fixture(t);
  const client = createTeamWallet();
  await client.connect();
  for (const available of [0, maxMoney]) {
    f.reply = r => ({...r, result:{...balance, available}});
    assert.equal((await client.balance()).available, available);
  }
  for (const patch of [{did:digest}, {address:'other'}, {utxos:[]}, {ordinaryAddress:address},
    ...[-1, 0.5, '0', maxMoney+1, NaN, Infinity].map(available => ({available}))]) {
    f.reply = r => ({...r, result:{...balance, ...patch}});
    await denied(client.balance);
  }
  f.reply = r => ({...r, result:{...balance, network:'other'}});
  await denied(client.balance, 'NETWORK');
});

test('no caller-supplied address, arbitrary purpose, malformed digest, or unsafe amount', async t => {
  const f = fixture(t);
  const client = createTeamWallet();
  await client.connect();
  for (const fn of [() => client.connect({address}), () => client.balance(address),
    () => client.signLogin(digest,'payment'), () => client.fundOrder(300000, termsHash, address)]) {
    await denied(fn, 'INVALID');
  }
  for (const invalid of [zero, '', digest.slice(2), digest + '00', digest.toUpperCase(), {digest}, null]) {
    await denied(() => client.signLogin(invalid), 'INVALID');
    await denied(() => client.fundOrder(300000, invalid), 'INVALID');
  }
  for (const n of [0, -1, 100000, 100001.5, '300000', 300000n, maxMoney-49999, NaN, Infinity]) {
    await denied(() => client.fundOrder(n, termsHash), 'INVALID');
  }
  assert.equal(f.calls.length, 1);
  for (const amount of [100001, maxMoney-50000]) {
    assert.deepEqual(await client.fundOrder(amount, termsHash), funding(amount));
  }
});

test('response must match login key and signing format, transaction ID, terms, amount and destination', async t => {
  const f = fixture(t);
  const client = createTeamWallet();
  await client.connect();
  for (const patch of [{signature:login.signature+'41'}, {signature:zero}, {publicKey:pubs[1]}, {digest}]) {
    f.reply = r => ({...r, result:{...login, ...patch}});
    await denied(() => client.signLogin(digest));
  }
  const signed = funding(300000);
  const change = funding(300000, 'a08601000000000023aa20' + destination + '87');
  f.reply = r => ({...r, result:change});
  assert.deepEqual(await client.fundOrder(300000, termsHash), change);
  const other = signed.raw.replace(termsHash, digest);
  for (const result of [{...signed, txid:digest}, {...signed, raw:'ab'}, {...signed, raw:'aa'.repeat(100001)},
    {...signed, address}, funding(300001), funding(300000,'',digest), {raw:other,txid:txId(other)}]) {
    f.reply = r => ({...r, result});
    await denied(() => client.fundOrder(300000, termsHash));
  }
});

test('overlapping connection or signing cannot replace identity or trigger a second request', async t => {
  const f = fixture(t);
  const client = createTeamWallet();
  await client.connect();
  let finish;
  f.reply = r => new Promise(resolve => { finish = () => resolve(r); });
  const order = client.fundOrder(300000, termsHash);
  await denied(client.connect, 'BUSY');
  await denied(() => client.fundOrder(300000, termsHash), 'BUSY');
  finish();
  assert.deepEqual(await order, funding(300000));
  assert.equal(f.calls.length, 2);
});

test('a timed-out order is never resubmitted', async t => {
  const f = fixture(t);
  const client = createTeamWallet();
  await client.connect();
  f.reply = () => new Promise(() => {});
  t.mock.method(globalThis, 'setTimeout', callback => { queueMicrotask(callback); });
  await denied(() => client.fundOrder(300000, termsHash), 'UNAVAILABLE');
  assert.deepEqual(f.calls.map(c => c.action), ['connect','fundOrder']);
});
