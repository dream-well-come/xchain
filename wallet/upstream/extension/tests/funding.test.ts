import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateRequest, type RequestV1 } from '../src/protocol/check.ts'
const req: RequestV1 = {
  v: 1,
  id: '1a'.repeat(16),
  network: 'xctest2',
  action: 'fundOrder',
  params: { amount: 1_100_000, termsHash: '2b'.repeat(32) },
}
test('direct payment accepts only an amount and a complete commitment, never a supplied transaction or payee', () => {
  validateRequest(req)
  for (const patch of [
    { amount: 0 },
    { amount: 100000 },
    { amount: -1 },
    { amount: 1.01 },
    { amount: '1100000' },
    { amount: 2 ** 54 },
    { raw: '00' },
    { to: 'stranger' },
    { termsHash: 'ab' },
    { termsHash: 'A'.repeat(64) },
    { fee: 0 },
    { ordinaryAddress: 'fake' },
  ]) {
    assert.throws(() =>
      validateRequest({ ...req, params: { ...req.params, ...patch } } as RequestV1),
    )
  }
})
import { walletBalance } from '../src/portfolio.ts'
import { addressFor } from '../src/core.ts'
import { address } from '../src/protocol/check.ts'
import { walletScripts } from '../src/spend.ts'
import { isolatedApi } from '../src/network.ts'
const from = addressFor(new Uint8Array(32).fill(8))
const account = { keys: ['11', '22', '33'].map((v) => v.repeat(32)), delay: 1440 }
const scripts = walletScripts(from, account)
const asset = { script: scripts.protocol, txid: '16'.repeat(32), vout: 0, amount: 600_000 }
const reserve = { ...asset, txid: '14'.repeat(32) }
const coins = [
  asset,
  { ...asset, script: scripts.ordinary, txid: '13'.repeat(32), amount: 400_000 },
]
const base = {
  network: 'xctest2',
  genesis: '514f3100cc9c337459762a37d658d8c646fadc1b9aa57a282ab6372f00f24d9e',
  tip: 'de'.repeat(32),
  height: 163,
  teamAnchor: null,
  lab: true,
  checkpoint: null,
  feePerKb: 1000,
  dust: 3829,
  address: from,
  account: address(account),
  utxos: coins,
  available: 1_000_000,
  locked: 1_500_000,
  reserved: [reserve],
  pending: 900_000,
  immature: 0,
  history: [],
}
test('confirmed ordinary and seller funds are available once, reserved funds and locks excluded', async () => {
  Object.assign(globalThis, {
    __API__: isolatedApi,
    chrome: { storage: { local: { getKeys: async () => [], get: async () => ({}) } } },
  })
  const serve = (patch: object = {}) =>
    (globalThis.fetch = async (url) => {
      const u = new URL(String(url))
      assert.equal(u.searchParams.get('account'), base.account)
      assert.equal(u.searchParams.get('daily'), account.keys[0])
      return Response.json({ ...base, ...patch })
    })
  serve()
  const view = await walletBalance(from, account)
  assert.equal(view.available, 1_000_000)
  assert.deepEqual(view.reserved, [reserve])
  for (const patch of [
    { account: from },
    { locked: undefined },
    { reserved: undefined },
    { reserved: [asset] },
    { reserved: [reserve, reserve] },
    { locked: -1 },
    { utxos: [{ ...asset, script: '00' }, coins[1]] },
    { utxos: [asset, asset], available: 1_200_000 },
    { available: 1_600_000 },
  ]) {
    serve(patch)
    await assert.rejects(walletBalance(from, account))
  }
})

import { blocksSpending, type Entry } from '../src/api.ts'
test('ambiguous, pending and detached outgoing payments block spending until proven replaced', () => {
  const row = { delta: -10, state: 'detached' } as Entry
  for (const state of ['detached', 'unknown', 'pending'] as const)
    assert.ok(blocksSpending({ ...row, state }))
  assert.ok(blocksSpending({ ...row, state: 'pending', superseded: true }))
  assert.equal(blocksSpending({ ...row, superseded: true }), false)
  assert.equal(blocksSpending({ ...row, state: 'confirmed', confirmations: 1 }), false)
  assert.equal(blocksSpending({ ...row, state: 'confirmed', confirmations: 0 }), true)
})
test('never send a joint identifier to an external wallet gateway', async () => {
  Object.assign(globalThis, { __API__: 'https://example.invalid' })
  let calls = 0
  globalThis.fetch = async (url) => {
    calls++
    assert.equal(new URL(String(url)).search, '')
    return Response.json({})
  }
  await assert.rejects(walletBalance(from, account))
  assert.equal(calls, 1)
})
