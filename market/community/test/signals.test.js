import test from 'node:test';
import assert from 'node:assert/strict';
import { createSignals } from '../demo/signals.js';
import { connectPeer } from '../src/rtc.js';
import { ephemeral, orderOf } from '../src/transfer.js';
import { digest } from '../src/vault.js';

const sdp = ['v=0', 'o=- 12 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
  'a=fingerprint:sha-256 ' + Array(32).fill('AB').join(':'), 'a=setup:actpass',
  'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144', ''].join('\r\n');
const buyerKey = (await ephemeral()).publicKey, sellerKey = (await ephemeral()).publicKey;
const binding = async (state, id = 'order') => digest(orderOf({ ...state, did: 'B' }, id).context);
const initial = await binding(setup().state);
const offer = { type: 'offer', sdp, publicKey: buyerKey, binding: initial };
const listen = { type: 'listen', publicKey: sellerKey, binding: initial };
const poll = id => ({ type: 'poll', id });

function setup(now) {
  const exchange = createSignals(now);
  const trade = { id: 'order', txId: 'tx', listingId: 'L', status: 'ordered',
    height: 1, index: 0, amount: '1', seller: 'S', buyer: 'B', delivery: 'key' };
  const listing = { id: 'L', seller: 'S', price: '1', delivery: 'key', fingerprint: 'dataset-v1:' + '0'.repeat(64) };
  const state = { trades: [trade], listings: [listing] };
  const send = (message, did, id = 'order') => exchange({ ...state, did }, id, message);
  return { send, buy: msg => send(msg, 'B'), sell: msg => send(msg, 'S'), trade, listing, state };
}

test('买卖双方任意顺序上线，只有本次买家可取回卖家应答且取走即清', () => {
  for (const buyerFirst of [true, false]) {
    const { buy, sell } = setup();
    const [first, last] = buyerFirst ? [buy(offer), sell(listen)] : [sell(listen), buy(offer)];
    const [b, s] = buyerFirst ? [first.id, last.id] : [last.id, first.id];
    assert.deepEqual(sell(poll(s)), {});
    assert.deepEqual(buy(poll(b)), {});
    assert.deepEqual(sell(poll(s)), { sdp, peer: b, peerKey: buyerKey });
    const answer = { type: 'answer', id: s, peer: b, sdp: sdp.replace('actpass', 'active') };
    sell(answer);
    assert.throws(() => sell(answer), /失效|无效/);
    assert.throws(() => buy(poll(s)), /无效/);
    assert.deepEqual(buy(poll(b)), { sdp: answer.sdp, peerKey: sellerKey });
    assert.throws(() => buy(poll(b)), /过期/);
  }
});

test('身份、交付方式、挂单、链状态及信令内容每次重新校验', async () => {
  const { send, buy, sell, listing, trade, state } = setup();
  assert.throws(() => send(offer, 'X'), /交易双方/);
  assert.throws(() => send(offer, 'B', 'unknown'), /交易双方/);
  for (const input of [null, listen, { ...offer, key: 'test' }, { ...offer, sdp: 'raw' }, { type: 'offer', sdp },
    { ...offer, binding: 'a'.repeat(64) }, { ...offer, publicKey: '04ff' },
    { ...offer, sdp: sdp + 'a=file:test' }, { ...offer, sdp: sdp + 'x'.repeat(16384) }]) {
    assert.throws(() => buy(input), /无效/);
  }
  assert.throws(() => sell(offer), /无效/);
  trade.status = 'locked';
  listing.fingerprint = 'stream-v1:' + 'a'.repeat(64);
  assert.throws(() => buy(offer), /无效/);
  const id = buy({ ...offer, binding: await binding(state) }).id;
  trade.status = 'confirmed';
  assert.deepEqual(buy(poll(id)), {});
  for (const [obj, prop, value] of [[trade, 'status', 'pending'], [trade, 'delivered', true], [trade, 'delivery', 'result'],
    [listing, 'price', '10'], [listing, 'seller', 'X'], [listing, 'fingerprint', 'demo:test']]) {
    const previous = obj[prop];
    obj[prop] = value;
    assert.throws(() => buy(poll(id)), /交易双方/);
    obj[prop] = previous;
  }
});

test('不同订单、重连、重新登记、超时不允许复用旧会话', async () => {
  let time = 0;
  const { send, sell, buy, state, trade } = setup(() => time);
  const old = buy(offer).id;
  const seller = sell(listen).id;
  buy(poll(old));
  const fresh = buy(offer).id;
  assert.throws(() => buy(poll(old)), /无效/);
  assert.deepEqual(sell(poll(seller)), {});
  buy(poll(fresh));
  assert.throws(() => sell({ type: 'answer', id: seller, peer: old, sdp }), /无效/);
  state.trades.push({ ...trade, id: 'other', txId: 'second' });
  assert.throws(() => send(offer, 'B', 'other'), /无效/);
  send({ ...offer, binding: await binding(state, 'other') }, 'B', 'other');
  assert.throws(() => send(poll(fresh), 'B', 'other'), /无效/);
  trade.txId = 'replaced';
  assert.throws(() => buy(poll(fresh)), /无效/);
  const current = buy({ ...offer, binding: await binding(state) }).id;
  time += 131000;
  assert.throws(() => buy(poll(current)), /过期/);
});

test('RC2 订单条款变动时拒绝旧连接和待配对公钥，已锁款禁止重连', async () => {
  const { state, trade, listing, sell, buy } = setup();
  Object.assign(trade, { network: 'xctest2', fingerprint: listing.fingerprint, lockFee: '1',
    settleFee: '1', commission: '0', sellerNet: '1', mode: 'bundle', license: 'use' });
  Object.assign(listing, { mode: trade.mode, license: trade.license });
  const hash = await binding(state);
  const id = buy({ ...offer, binding: hash }).id;
  trade.lockFee = '2';
  assert.throws(() => buy(poll(id)), /无效/);
  assert.throws(() => sell({ ...listen, binding: hash }), /无效/);
  trade.status = 'locked';
  assert.throws(() => buy(poll(id)), /交易双方/);
});

test('取消的握手不发送信令，非法角色拒绝连接', async () => {
  await assert.rejects(connectPeer({ role: 'buyer', signal: AbortSignal.abort(), exchange: assert.fail }), { name: 'AbortError' });
  await assert.rejects(connectPeer({ role: 'other', exchange: assert.fail }), /角色/);
});
