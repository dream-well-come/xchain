import assert from 'node:assert/strict'
import { test } from 'node:test'
import { balance } from '../src/api.ts'
import { validNetwork, followerApi, isolatedApi, legacyApi } from '../src/network.ts'
import { identity } from '../src/protocol/state.ts'
import { address } from '../src/protocol/check.ts'

const base = {
  network: 'xctest2',
  genesis: '514f3100cc9c337459762a37d658d8c646fadc1b9aa57a282ab6372f00f24d9e',
  tip: 'a7'.repeat(32),
  feePerKb: 1000,
  dust: 3829,
}
const team = {
  ...base,
  height: 2089,
  checkpoint: 'eb3ff50ffac03f757d5d0d509c9490b299fe24fa843622f079f78607a1b08224',
  teamAnchor: '59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6',
}
const isolated = { ...base, height: 101, lab: true, checkpoint: null, teamAnchor: null }
test('24971 accepts isolated lab 101 or later only, 24961 retains the prior 102 threshold', () => {
  assert.ok(validNetwork(isolated, isolatedApi))
  assert.ok(validNetwork({ ...isolated, height: 102 }, isolatedApi))
  for (const patch of [
    { height: 100 },
    { height: 101.5 },
    { lab: false },
    { lab: undefined },
    { lab: 1 },
    { checkpoint: team.checkpoint },
    { teamAnchor: team.teamAnchor },
    { tip: '00'.repeat(32) },
  ])
    assert.ok(!validNetwork({ ...isolated, ...patch }, isolatedApi))
  assert.ok(!validNetwork(team, isolatedApi))
  assert.ok(!validNetwork(isolated, legacyApi))
  assert.ok(validNetwork({ ...isolated, height: 102 }, legacyApi))
  assert.ok(validNetwork({ ...team, height: 102, teamAnchor: undefined }, legacyApi))
})
test('24972 requires both team checkpoints and live history, even if an isolated node reports the right network', () => {
  for (const mode of [followerApi, 'https://wallet.example']) {
    assert.ok(validNetwork(team, mode))
    assert.ok(validNetwork({ ...team, lab: false }, mode))
    assert.ok(validNetwork({ ...team, height: 2073, tip: team.teamAnchor }, mode))
    assert.ok(!validNetwork({ ...isolated, height: team.height }, mode))
    for (const patch of [
      { lab: true },
      { lab: 'false' },
      { lab: null },
      { network: 'other' },
      { genesis: team.tip },
      { height: 2072 },
      { height: 2073 },
      { checkpoint: null },
      { teamAnchor: null },
      { teamAnchor: team.tip },
      { checkpoint: team.tip },
    ]) {
      assert.ok(!validNetwork({ ...team, ...patch }, mode))
    }
  }
})
test('ordinary account refuses mixed history and permits a 101-block isolated cold start', async (t) => {
  const sender = 'fixture'
  let response: unknown
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, (globalThis as any).__API__ + '/v1/wallet/' + sender)
    return Response.json(response)
  })
  const state = { address: sender, available: 0, immature: 0, pending: 0, utxos: [], history: [] }
  for (const [api, good, bad] of [
    [isolatedApi, isolated, team],
    [followerApi, team, { ...team, lab: true }],
  ] as const) {
    Object.assign(globalThis, { __API__: api })
    response = { ...good, ...state }
    assert.equal((await balance(sender)).height, good.height)
    response = { ...bad, ...state }
    await assert.rejects(balance(sender), /网络或区块/)
  }
})
test('protocol identity compares tip and height, never sends the account to a gateway reporting a different mode', async (t) => {
  const keys = {
    account: { keys: ['11', '22', '33'].map((s) => s.repeat(32)), delay: 1440 },
    publicKey: '01' + '4b'.repeat(1312),
    refundPublicKey: '01' + '53'.repeat(1312),
  }
  const snapshot = {
    ...keys,
    address: address(keys.account),
    network: 'xctest2',
    did: null,
    status: 'unregistered',
  }
  let status: unknown,
    result: unknown,
    calls = 0
  t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
    const root = (globalThis as any).__API__ + '/v1/'
    assert.equal(opts.redirect, 'error')
    assert.equal(opts.cache, 'no-store')
    assert.equal(opts.credentials, 'omit')
    if (url === root + 'status') {
      assert.equal(opts.method, 'GET')
      return Response.json(status)
    }
    assert.equal(url, root + 'protocol/check')
    assert.equal(opts.method, 'POST')
    calls++
    return Response.json(result)
  })
  for (const [api, good, bad] of [
    [isolatedApi, isolated, team],
    [followerApi, team, { ...team, lab: true }],
  ] as const) {
    Object.assign(globalThis, { __API__: api })
    calls = 0
    status = bad
    result = { ...snapshot, height: good.height, tip: good.tip }
    await assert.rejects(identity(keys), { code: 'NETWORK' })
    assert.equal(calls, 0)
    status = good
    assert.equal((await identity(keys)).height, good.height)
    for (const patch of [
      { height: good.height + 1 },
      { tip: 'e0'.repeat(32) },
      { network: 'xcpriv' },
    ]) {
      result = { ...snapshot, height: good.height, tip: good.tip, ...patch }
      await assert.rejects(identity(keys), { code: 'NETWORK' })
    }
  }
})

test('explicit 429 caps the wait at ten seconds, retries each read once under the original deadline and rechecks the branch', async (t) => {
  Object.assign(globalThis, { __API__: isolatedApi })
  const keys = {
    account: { keys: ['11', '22', '33'].map((k) => k.repeat(32)), delay: 1440 },
    publicKey: '01' + '4b'.repeat(1312),
    refundPublicKey: '01' + '53'.repeat(1312),
  }
  const seen = new Map<string, RequestInit>()
  const waits: number[] = []
  t.mock.method(globalThis, 'setTimeout', (fn: () => void, ms: number) => {
    waits.push(ms)
    queueMicrotask(fn)
    return 1
  })
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const first = seen.get(url)
    if (!first) {
      seen.set(url, options)
      return new Response(null, { status: 429, headers: { 'Retry-After': '18' } })
    }
    assert.equal(options.signal, first.signal)
    assert.equal(options.body, first.body)
    if (url === isolatedApi + '/v1/status') return Response.json(isolated)
    assert.equal(url, isolatedApi + '/v1/protocol/check')
    return Response.json({ height: isolated.height, tip: 'ab'.repeat(32) })
  })
  await assert.rejects(identity(keys), { code: 'NETWORK' })
  assert.deepEqual(waits, [10000, 10000])
})
test('no fallback on missing Retry-After, server failure, persistent 429, or deadline expiry', async (t) => {
  Object.assign(globalThis, { __API__: isolatedApi })
  let calls = 0,
    status = 429,
    after = ''
  t.mock.method(globalThis, 'fetch', async () => {
    calls++
    return new Response(null, { status, headers: after ? { 'Retry-After': after } : {} })
  })
  for (const [code, delay, count] of [
    [429, '', 1],
    [429, 'invalid', 1],
    [503, '1', 1],
    [429, '0', 2],
  ] as const) {
    calls = 0
    status = code
    after = delay
    await assert.rejects(identity({} as any), { code: 'UNAVAILABLE' })
    assert.equal(calls, count)
  }
  calls = 0
  after = '10'
  const timer = new AbortController()
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 12000)
    return timer.signal
  })
  const waiting = identity({} as any)
  await new Promise((resolve) => setImmediate(resolve))
  timer.abort()
  await assert.rejects(waiting, { code: 'UNAVAILABLE' })
  assert.equal(calls, 1)
})
