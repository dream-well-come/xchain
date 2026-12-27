import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { addressFor, quote, sign, validateAddress, type Coin, type Quote } from '../src/core.ts';

function oracle(input: unknown) {
  const local = fileURLToPath(new URL('../../../.venv/bin/python', import.meta.url));
  const python = process.env.XCHAIN_PYTHON || (existsSync(local) ? local : 'python3');
  const script = fileURLToPath(new URL('./verify_native.py', import.meta.url));
  const result = spawnSync(python, ['-IB', script], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 30_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const seed = crypto.getRandomValues(new Uint8Array(32));
after(() => seed.fill(0));
const source = addressFor(seed);
const { sourceScript, destination, wrongNetwork, scriptAddress } = oracle({ source });
const dust = 3829;
function coin(amount: number, vout = 1): Coin {
  return { txid: '0123456789abcdef'.repeat(4), vout, amount, script: sourceScript };
}
const pay = (inputs: Coin[], amount = 10_000, rate = 1000) => quote(source, inputs, destination, amount, rate, dust);
const signed = (q: Quote) => ({ source, q, ...sign(seed, q) });

test('RC2 P2PQH • network, checksum, case, length, seed and script type', () => {
  assert.equal(addressFor(seed), source);
  for (const addr of [source, destination, destination.toUpperCase()]) assert.ok(validateAddress(addr));
  const last = destination.endsWith('q') ? 'p' : 'q';
  for (const bad of [
    wrongNetwork, scriptAddress, destination.replace('xctesttwo:', 'xctest:'),
    destination.slice(0, -1) + last, destination.slice(1), destination + ' ', destination + '\n',
    destination.replace('xc', 'Xc'), destination.replace('xc', 'ｘc'),
  ]) {
    assert.equal(validateAddress(bad), false);
    assert.throws(() => quote(source, [coin(20_000)], bad, 10_000, 1000, dust));
  }
  assert.throws(() => addressFor(new Uint8Array(31)));
  assert.throws(() => quote(source, [coin(20_000)], source.toUpperCase(), 10_000, 1000, dust));
});

test('exact byte fees, dust change and deterministic largest-first selection', () => {
  assert.throws(() => pay([coin(13_838)]), /余额不足/);
  assert.equal(pay([coin(13_839)]).fee, 3839);
  const noChange = pay([coin(10_000 + 3885 + dust - 1)]);
  assert.equal(noChange.change, 0);
  assert.equal(noChange.fee, 3885 + dust - 1);
  const withChange = pay([coin(10_000 + 3885 + dust)]);
  assert.equal(withChange.change, dust);
  assert.equal(withChange.fee, 3885);
  assert.equal(pay([coin(40_000)], 10_000, 1001).fee, 3889);
  const inputs = [coin(9_000, 0), coin(12_000, 2), coin(25_000, 1)];
  const q = pay(inputs, 26_000);
  assert.deepEqual(q.inputs.map(c => c.vout), [1, 2]);
  assert.deepEqual(inputs.map(c => c.vout), [0, 2, 1]);
  assert.equal(q.fee, 11_000);
  assert.equal(q.change, 0);
  assert.throws(() => pay(Array.from({length: 27}, (_, i) => coin(100_000, i)), 2_550_000), /输入过多/);
});

test('bad inputs, overflows, repeated outputs, native-only, and fee policy', () => {
  for (const amount of [NaN, Infinity, -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1, 2_100_000_000_000_001]) {
    assert.throws(() => pay([coin(amount)]));
    assert.throws(() => pay([coin(40_000)], amount));
  }
  for (const input of [
    { ...coin(40_000), txid: '00' }, coin(40_000, -1), coin(40_000, 2**32),
    { ...coin(40_000), script: '76a820' + '00'.repeat(32) + '88bd' },
    { ...coin(40_000), tokenData: { amount: 1 } },
  ]) assert.throws(() => pay([input]));
  assert.throws(() => pay([coin(40_000), { ...coin(40_000), txid: coin(40_000).txid.toUpperCase() }]), /重复/);
  assert.throws(() => pay([]));
  assert.throws(() => pay([coin(40_000)], dust - 1));
  for (const rate of [0, -1, 1.1, 999, 100_001]) assert.throws(() => pay([coin(40_000)], 10_000, rate));
  assert.throws(() => quote(source, [coin(1_000_000)], destination, 600_000, 1000, 500_000));
});

test('only the locally approved immutable quote can be signed once by its owner', () => {
  const original = coin(40_000);
  const q = pay([original]);
  original.amount++;
  assert.equal(q.inputs[0]!.amount, 40_000);
  assert.ok(Object.isFrozen(q) && Object.isFrozen(q.inputs) && Object.isFrozen(q.inputs[0]));
  assert.throws(() => sign(seed, { ...q, to: source }), /失效/);
  assert.throws(() => sign(seed, JSON.parse(JSON.stringify(q))), /失效/);
  const other = crypto.getRandomValues(new Uint8Array(32));
  try { assert.throws(() => sign(other, q), /钱包/); }
  finally { other.fill(0); }
  sign(seed, q);
  assert.throws(() => sign(seed, q), /失效/);
});

test('Python RC2 SDK + OpenSSL verify every input, transaction ID, fee, change and tamper rejection', () => {
  const payments = [
    signed(pay([coin(13_839)])),
    signed(pay([coin(10_000_000_000, 0)], 1_000_000_000)),
    signed(pay([coin(20_000, 0), coin(19_000, 257)], 25_000, 1001)),
    signed(pay([coin(1_500_000_000_000_000)], 1_000_000_000_000_000)),
    signed(pay(Array.from({length: 26}, (_, i) => coin(100_000, i)), 2_490_000)),
  ];
  for (const { q, raw } of payments) {
    assert.equal(raw.length / 2, 10 + 3783 * q.inputs.length + (q.change ? 92 : 46));
  }
  assert.equal(oracle({ payments }).checked, payments.length);
});

