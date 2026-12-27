import assert from 'node:assert/strict'
import { test } from 'node:test'
import { open, pack, passwordPolicy, protect, restoreFile, unpack, validate } from '../src/vault.ts'
import { addressFor } from '../src/core.ts'

test('exported JSON restores the same wallet and rejects a wrong password or changed data', async () => {
  const seed = crypto.getRandomValues(new Uint8Array(32))
  const pass = crypto.randomUUID()
  try {
    assert.throws(() => passwordPolicy('short', 'short'))
    assert.throws(() => passwordPolicy(pass, pass + '!'))
    passwordPolicy(pass, pass)
    const saved = await protect(seed, pass)
    const file = new File([JSON.stringify(saved)], 'test.json')
    const v = await restoreFile(file)
    assert.equal(v.address, addressFor(seed))
    const restored = await open(v, pass)
    try {
      assert.ok(restored.every((b, i) => b === seed[i]) && restored.length === seed.length)
    } finally { restored.fill(0) }
    await assert.rejects(open(v, crypto.randomUUID()))
    const first = v.ciphertext[0] === 'A' ? 'B' : 'A'
    await assert.rejects(open({...v, ciphertext: first + v.ciphertext.slice(1)}, pass))
    assert.throws(() => validate({...v, iterations: 1}))
    await assert.rejects(restoreFile(new File([' '.repeat(4097)], 'large.json')))
  } finally { seed.fill(0) }
})

test('signed draft binds the destination and totals without network access', async () => {
  Object.assign(globalThis, {chrome: {runtime: {id: 'a'.repeat(32)}}, __LAB__: false, __FOLLOWER__: false, __API__: 'https://wallet.example'})
  const seed = crypto.getRandomValues(new Uint8Array(32))
  try {
    const payment = {txid: 'a'.repeat(64), to: addressFor(seed), amount: 10000, fee: 4000, time: Date.now()}
    const raw = 'ff'.repeat(16000)
    const draft = await pack(seed, payment, raw)
    assert.equal((await unpack(seed, draft)).raw, raw)
    await assert.rejects(unpack(seed, {...draft, amount: payment.amount + 1}))
    await assert.rejects(unpack(seed, {...draft, to: 'other'}))
  } finally { seed.fill(0) }
})
