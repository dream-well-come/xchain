import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { addressFor, type Coin } from '../src/core.ts'
import { walletScripts } from '../src/spend.ts'
import { walletBalance, type Portfolio } from '../src/portfolio.ts'
import { reviewFunding, authorizeFunding } from '../src/protocol/funding.ts'
import { address, type Snapshot } from '../src/protocol/check.ts'
import type { Context } from '../src/protocol/state.ts'
import type { Bundle } from '../src/unified.ts'
import { isolatedApi, followerApi } from '../src/network.ts'
import { applyFundingHolds } from '../src/fundingJournal.ts'
import { reconcile, type Entry } from '../src/api.ts'

const ordinary = crypto.getRandomValues(new Uint8Array(32))
after(() => ordinary.fill(0))
const from = addressFor(ordinary)
const account = { keys: ['11', '22', '33'].map((v) => v.repeat(32)), delay: 1440 }
const s = {
  address: address(account),
  account,
  height: 160,
  tip: '21'.repeat(32),
  status: 'active',
  did: '42'.repeat(32),
} as Snapshot
const bundle = { ordinary: { address: from } } as Bundle
const frames = (key = 'aa') =>
  ({
    origin: 'http://127.0.0.1:4178',
    ends: Date.now() + 100000,
    request: {
      v: 1,
      id: '1a'.repeat(16),
      network: 'xctest2',
      action: 'fundOrder',
      params: { amount: 300000, termsHash: key.repeat(32) },
    },
  }) as Context
const coin = (tx: string, amount: number): Coin => ({
  txid: tx.repeat(32),
  script: walletScripts(from, account).ordinary,
  vout: 0,
  amount,
})
const first = coin('12', 220000),
  second = coin('14', 180000),
  later = coin('16', 750000)
function fixture() {
  const records: Record<string, any> = {}
  const local = {
    getKeys: async () => Object.keys(records),
    remove: async (k: string) => {
      delete records[k]
    },
    get: async (keys: string | string[] | null) =>
      Object.fromEntries(
        (keys === null ? Object.keys(records) : [keys].flat())
          .filter((k) => k in records)
          .map((k) => [k, structuredClone(records[k])]),
      ),
    set: async (values: object) => Object.assign(records, structuredClone(values)),
  }
  const view: Portfolio = {
    network: 'xctest2',
    genesis: '514f3100cc9c337459762a37d658d8c646fadc1b9aa57a282ab6372f00f24d9e',
    tip: s.tip,
    height: s.height,
    teamAnchor: null,
    lab: true,
    checkpoint: null,
    feePerKb: 1000,
    dust: 3829,
    address: from,
    account: s.address,
    utxos: [first, second],
    reserved: [],
    locked: 0,
    available: 400000,
    immature: 0,
    pending: 0,
    history: [],
  }
  Object.assign(globalThis, {
    __API__: isolatedApi,
    __LAB__: true,
    chrome: { runtime: { id: 'b'.repeat(32) }, storage: { local } },
    fetch: async () => Response.json(view),
  })
  const review = (key?: string) => reviewFunding(frames(key), bundle, s)
  const authorize = (f: Awaited<ReturnType<typeof review>>) =>
    authorizeFunding(f, ordinary, undefined, () => {})
  return { records, view, review, authorize }
}
test('签字中断锁住原输入，其他订单与转账无法重复选用；新到账仍可正常使用', async () => {
  const { records, view, review, authorize } = fixture()
  const f = await review()
  const signed = await authorize(f)
  assert(!JSON.stringify(records).includes(signed.raw))
  const held = await walletBalance(from, account)
  assert.equal(held.available, 0)
  assert.equal(held.submitting, 400000)
  assert.deepEqual(held.utxos, [])
  await assert.rejects(review('bb'), { code: 'BALANCE' })
  view.utxos = [later, second, first]
  view.available += later.amount
  const other = await review('bb')
  assert.deepEqual(other.quote.inputs, [later])
  const retry = await review()
  assert.deepEqual(retry.quote.inputs, [first, second])
  assert.deepEqual(await authorize(retry), signed)
  assert.equal(Object.keys(records).length, 1)
  view.utxos = [later, first]
  view.available -= second.amount
  await assert.rejects(review(), { code: 'WAITING' })
})
test('普通、协议与网络隔离，未确认时保留密文；确认或已被有效链替代时只留交易号', async () => {
  for (const outcome of ['confirmed', 'detached', 'unknown'] as const) {
    const { records, view, review, authorize } = fixture()
    const f = await review(),
      signed = await authorize(f)
    for (const isolated of [{ address: 'other' }, { account: 'other' }]) {
      const other = await applyFundingHolds({ ...structuredClone(view), ...isolated })
      assert.equal(other.submitting, 0)
      assert.equal(other.available, view.available)
    }
    Object.assign(globalThis, { __API__: followerApi })
    assert.equal((await applyFundingHolds(structuredClone(view))).submitting, 0)
    Object.assign(globalThis, { __API__: isolatedApi })
    const e: Entry = {
      state: 'pending',
      txid: signed.txid,
      delta: -50000,
      confirmations: 0,
      height: null,
      time: 1,
      fee: 50000,
    }
    view.history = [e]
    view.utxos = []
    view.available = 0
    assert.equal((await walletBalance(from, account)).submitting, 0)
    assert.ok(records[f.id].sealed)
    view.history =
      outcome !== 'confirmed'
        ? [{ ...e, state: outcome, superseded: true }]
        : [{ ...e, state: 'confirmed', confirmations: 1, height: 160 }]
    await walletBalance(from, account)
    assert.deepEqual(records[f.id], { txid: signed.txid })
    view.history = []
    view.utxos = [later]
    view.available = later.amount
    await assert.rejects(review(), { code: 'REPLAY' })
  }
})

test('不接受另一站点借同一摘要重送，不在未支持资金预留的网关发起备款', async () => {
  const { records, review, authorize } = fixture()
  const f = await review()
  const stale = await review()
  await authorize(f)
  await assert.rejects(authorize(stale), { code: 'WAITING' })
  await assert.rejects(reviewFunding({ ...frames(), origin: 'http://127.0.0.1:4179' }, bundle, s), {
    code: 'WAITING',
  })
  Object.assign(globalThis, { __API__: 'https://example.invalid' })
  await assert.rejects(review(), { code: 'NETWORK' })
  assert.equal(Object.keys(records).length, 1)
})

const sent = '83'.repeat(32)
const terminal: Entry = {
  txid: sent,
  delta: -111111,
  fee: 11111,
  confirmations: 1,
  height: 160,
  state: 'confirmed',
  time: 1,
}
const pending: Entry = { ...terminal, confirmations: 0, height: null, state: 'pending' }
const sending = { txid: sent, to: from, amount: 100000, fee: 11111, time: 1 }
test('未刷新首页时，备款在付款锁内只读核对同一笔旧转账，确认或有替代证据后可继续', async () => {
  const { records, view, review } = fixture()
  records.sending = sending
  for (const proof of [
    terminal,
    { ...pending, state: 'detached', superseded: true },
    { ...pending, state: 'unknown', superseded: true },
  ] as Entry[]) {
    view.history = [proof]
    assert.equal((await review()).quote.amount, 300000)
    assert.deepEqual(records.sending, sending)
  }
  for (const bad of [
    pending,
    { ...pending, superseded: true },
    { ...pending, state: 'detached' },
    { ...pending, state: 'unknown' },
    { ...terminal, confirmations: 0 },
    { ...terminal, txid: '55'.repeat(32) },
  ] as Entry[]) {
    view.history = [bad]
    await assert.rejects(review(), { code: 'WAITING' })
  }
  view.history = [terminal, { ...pending, txid: '55'.repeat(32) }]
  await assert.rejects(review(), { code: 'WAITING' })
})
test('刷新仅清理确有终态的同号转账，不误删等锁时写入的新付款', async () => {
  const { records, view } = fixture()
  const original = Object.getOwnPropertyDescriptor(navigator, 'locks')
  let replaced = false
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: async (name: string, run: () => Promise<boolean>) => {
        assert.equal(name, 'xchain-payment')
        if (replaced) records.sending = { ...sending, txid: '56'.repeat(32) }
        return run()
      },
    },
  })
  try {
    for (const state of ['unknown', 'detached'] as const) {
      records.sending = sending
      view.history = [{ ...pending, state }]
      assert.equal(await reconcile(view), true)
      assert.deepEqual(records.sending, sending)
      view.history = [{ ...pending, state, superseded: true }]
      assert.equal(await reconcile(view), false)
      assert.equal(records.sending, undefined)
    }
    for (const e of [
      pending,
      { ...pending, superseded: true },
      { ...terminal, confirmations: 0 },
    ]) {
      records.sending = sending
      view.history = [e]
      assert.equal(await reconcile(view), true)
      assert.deepEqual(records.sending, sending)
    }
    view.history = [terminal]
    replaced = true
    assert.equal(await reconcile(view), true)
    assert.equal(records.sending.txid, '56'.repeat(32))
  } finally {
    if (original) Object.defineProperty(navigator, 'locks', original)
    else Reflect.deleteProperty(navigator, 'locks')
  }
})
