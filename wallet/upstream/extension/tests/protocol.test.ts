import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js'
import { bytesToHex as hex, hexToBytes as decode } from '@noble/hashes/utils.js'
import { createHash } from 'node:crypto'
import {
  fromSender,
  validateRequest,
  keyHash,
  program,
  address,
  condition,
  inspect,
  origins,
} from '../src/protocol/check.ts'
import { createWallet, signRequest, unlock } from '../src/protocol/keys.ts'
import { checkGrant, sameBranch } from '../src/protocol/state.ts'
Object.assign(globalThis, { __API__: 'http://127.0.0.1:24961' })
const pass = crypto.randomUUID()
const w = await createWallet(pass, pass, 1440),
  keys = w.keys
const daily = await unlock(w, pass, false),
  refund = await unlock(w, pass, true)
after(() => {
  daily.fill(0)
  refund.fill(0)
})
const origin = origins[0],
  base = { v: 1, network: 'xctest2', id: 'ba'.repeat(16) }
function vectors(block = 120, amount = 200000, delay = 1440) {
  const payload = { keys: { ...keys, account: { ...keys.account, delay } }, block, amount }
  const v = spawnSync(
    process.env.XCHAIN_PYTHON || 'python3',
    ['-IB', fileURLToPath(new URL('./protocol_vectors.py', import.meta.url))],
    { input: JSON.stringify(payload), encoding: 'utf8' },
  )
  assert.equal(v.status, 0, v.stderr)
  return JSON.parse(v.stdout)
}
const inputs = vectors()
const requests = inputs.entries.map(({ action, params }: any) => ({ ...base, action, params }))
test('four distinct encrypted keys, original ordinary vault cannot be substituted', async () => {
  assert.equal(new Set([...keys.account.keys, keyHash(keys.refundPublicKey)]).size, 4)
  assert.equal(w.boxes.length, 4)
  await assert.rejects(unlock(w, crypto.randomUUID(), false))
  await assert.rejects(unlock({ ...w, boxes: w.boxes.slice().reverse() }, pass, false))
  await assert.rejects(createWallet(pass, pass, 719))
})
test('strict origin, top-level active document, exact fields and domains', () => {
  const source = { origin, url: origin + '/market', tab: { id: 22 }, frameId: 0 } as any
  assert.equal(fromSender(source), origin)
  for (const patch of [
    { frameId: 1 },
    { url: origins[1] + '/' },
    { origin: 'null' },
    { id: 'other' },
    { documentLifecycle: 'prerender' },
    { origin: 'http://127.0.0.1:4180' },
  ])
    assert.throws(() => fromSender({ ...source, ...patch }))
  for (const patch of [
    { v: 2 },
    { network: 'mainnet' },
    { id: 'Z'.repeat(32) },
    { action: 'rawSign' },
    { origin },
    { params: { raw: '00' } },
    { params: { purpose: 'bad x', digest: '00'.repeat(32) } },
  ])
    assert.throws(() => validateRequest({ ...requests[0], ...patch }))
})
test('RC2 native account, payment program, address, ALL|FORKID signatures and digest parity', () => {
  for (const [block, amount, delay] of [
    [120, 200000, 1440],
    [127, 32768, 720],
    [32764, 123456789000, 5040],
    [16777215, 2147483648, 1024],
  ]) {
    const v = vectors(block, amount, delay),
      k = { ...keys, account: { ...keys.account, delay } }
    assert.equal(hex(program(k.account)), v.funds)
    assert.equal(hex(program(k.account, true)), v.credential)
    assert.equal(address(k.account), v.address)
    assert.equal(hex(condition(v.entries[3].params.payment)), v.redeem)
    for (const { action, params, digest } of v.entries) {
      const req = { ...base, action, params } as any
      const ret = action === 'signRefund',
        height = ret ? block + 36 : block - 1
      assert.equal(inspect(req, k, height, origin).digest, digest)
      const signed = signRequest(ret ? refund : daily, req, k, height, origin, digest)
      assert.equal(signed.digest, digest)
      assert.equal(signed.signature.length, 4842)
      assert.equal(signed.signature.slice(-2), '41')
      assert.ok(
        ml_dsa44.verify(
          decode(signed.signature.slice(0, -2)),
          decode(digest),
          decode(signed.publicKey.slice(2)),
          { context: new TextEncoder().encode('XCHAIN-xctest2-tx-v1') },
        ),
      )
    }
  }
})
test('message signatures bind real origin, purpose and independent context', () => {
  const req = {
    ...base,
    action: 'signMessage',
    params: { purpose: 'order', digest: 'ab'.repeat(32) },
  } as any
  const digest = createHash('sha256')
    .update('xchain-web/1\0' + origin + '\0order\0')
    .update(decode(req.params.digest))
    .digest('hex')
  const signed = signRequest(daily, req, keys, 119, origin, digest)
  assert.equal(signed.signature.length, 4840)
  assert.ok(
    ml_dsa44.verify(decode(signed.signature), decode(digest), decode(keys.publicKey.slice(2)), {
      context: new TextEncoder().encode('XCHAIN-web-xctest2-msg-v1'),
    }),
  )
  assert.throws(() => signRequest(daily, req, keys, 119, origins[1], digest))
  req.params.purpose = 'session'
  assert.throws(() => signRequest(daily, req, keys, 119, origin, digest))
})
test('changing bytecode, duplicate authorities, wrong heights, early or misdirected refunds fail closed', () => {
  for (const [i, r] of requests.entries()) {
    const c = structuredClone(r),
      params = c.params.registration || c.params
    params.raw += '00'
    assert.throws(() => inspect(c, keys, i === 4 ? 156 : 119, origin))
    params.raw = params.raw.slice(0, -2)
    params.prevout.amount++
    assert.throws(() => inspect(c, keys, i === 4 ? 156 : 119, origin))
  }
  const lock = requests[3],
    back = requests[4]
  for (const patch of [
    { fee: 49000 },
    { claimant: keys.account.keys[2] },
    { refundKey: lock.params.payment.claimant },
    { sellerAccount: keys.account },
    { margin: 35 },
    { wait: 5 },
    { refundAccount: lock.params.payment.sellerAccount },
    { secretHash: '77'.repeat(32) },
  ]) {
    for (const [r, h] of [
      [lock, 119],
      [back, 156],
    ]) {
      const c = structuredClone(r)
      Object.assign(c.params.payment, patch)
      assert.throws(() => inspect(c, keys, h, origin))
    }
  }
  assert.throws(() => inspect(lock, keys, 120, origin))
  assert.throws(() => inspect(back, keys, 155, origin))
  assert.throws(() => signRequest(daily, back, keys, 156, origin, inputs.entries[4].digest))
  assert.throws(() => signRequest(refund, lock, keys, 119, origin, inputs.entries[3].digest))
  const swapped = structuredClone(requests[2])
  swapped.params.termsHash = '03'.repeat(32)
  assert.throws(() => inspect(swapped, keys, 119, origin))
})
test('session and status gates refuse branch or identity changes, allow original refund after pause', () => {
  const tip = '12'.repeat(32)
  assert.throws(() => sameBranch({ height: 123, tip }, { height: 123, tip: 'ab'.repeat(32) }))
  const s = { address: address(keys.account), did: null, status: 'unregistered' } as any
  const c = { grant: { ...s, api: __API__ }, request: requests[0] } as any
  checkGrant(c, s)
  c.request = requests[1]
  assert.throws(() => checkGrant(c, s))
  c.request = requests[4]
  checkGrant(c, { ...s, status: 'recovering' })
  c.request = { action: 'signMessage', params: { purpose: 'session' } }
  checkGrant(c, s)
  assert.throws(() => checkGrant(c, { ...s, status: 'pending' }))
  for (const status of ['pending', 'recovering', 'conflict']) {
    const paused = { ...s, status, did: '08'.repeat(32) }
    const connected = { ...c, grant: { ...paused, api: __API__ } }
    checkGrant(connected, paused)
    checkGrant({ ...connected, request: requests[4] }, paused)
    for (const bad of [
      requests[0],
      requests[1],
      requests[3],
      ...['listing', 'order', 'session.new'].map((purpose) => ({
        action: 'signMessage',
        params: { purpose },
      })),
    ]) {
      assert.throws(() => checkGrant({ ...connected, request: bad }, paused))
    }
  }
})

test('only the designated external refund key can authorize repayment to the original buyer', async () => {
  const pass = crypto.randomUUID(),
    third = await createWallet(pass, pass, 720)
  const ext = await unlock(third, pass, true)
  try {
    const replacement = { ...keys, refundPublicKey: third.keys.refundPublicKey }
    const v = spawnSync(
      process.env.XCHAIN_PYTHON || 'python3',
      ['-IB', fileURLToPath(new URL('./protocol_vectors.py', import.meta.url))],
      { input: JSON.stringify({ keys: replacement }), encoding: 'utf8' },
    )
    assert.equal(v.status, 0, v.stderr)
    const entries = JSON.parse(v.stdout).entries
    const req = (i: number) =>
      ({ ...base, action: entries[i].action, params: entries[i].params }) as any
    assert.ok(inspect(req(3), keys, 119, origin).rows.some(([name]) => name.includes('第三方')))
    signRequest(daily, req(3), keys, 119, origin, entries[3].digest)
    assert.throws(() => signRequest(refund, req(4), keys, 156, origin, entries[4].digest))
    const review = inspect(req(4), third.keys, 156, origin)
    assert.ok(review.rows.some(([, value]) => value === address(keys.account)))
    const signed = signRequest(ext, req(4), third.keys, 156, origin, entries[4].digest)
    assert.ok(signed.publicKey === third.keys.refundPublicKey)
  } finally {
    ext.fill(0)
  }
})
