import assert from 'node:assert/strict'
import { test } from 'node:test'
import { protect, open } from '../src/vault'
import { addressFor } from '../src/core'
import { createWallet } from '../src/protocol/keys'
import { address } from '../src/protocol/check'
import { authKey, grantFor, wallet } from '../src/protocol/state'
import {
  createBundle,
  migrateBundle,
  changePassword,
  inventory,
  saveBundle,
  openBundle,
  unlockOrdinary,
  readBackup,
  unlockProtocol,
  type Bundle,
} from '../src/unified'

const api = 'http://127.0.0.1:24971'
Object.assign(globalThis, { __API__: api })
const password = () => crypto.randomUUID()
const file = (v: unknown) => new File([JSON.stringify(v)], 'wallet.json')
async function verify(b: Bundle, p: string) {
  const key = await openBundle(b, p)
  try {
    assert.equal(addressFor(key), b.ordinary.address)
  } finally {
    key.fill(0)
  }
}
test('single encrypted backup restores five independent roles and binds delay, keys and network', async () => {
  const p = password()
  const b = await createBundle(p, p, 1440)
  const saved = (await readBackup(file(b))) as Bundle
  const { protocol: w } = saved
  assert.equal(w.keys.account.delay, 1440)
  assert.equal(new Set([saved.ordinary, ...w.boxes].map((v) => v.address)).size, 5)
  await verify(saved, p)
  const normal = await unlockOrdinary(saved, p)
  try {
    assert.equal(addressFor(normal), saved.ordinary.address)
  } finally {
    normal.fill(0)
  }
  await assert.rejects(verify(saved, password()))
  const swapped = structuredClone(saved)
  swapped.protocol.boxes.reverse()
  const shifted = structuredClone(saved)
  shifted.protocol.keys.account.delay++
  await assert.rejects(verify(shifted, p))
  await assert.rejects(unlockOrdinary(shifted, p))
  await assert.rejects(unlockProtocol(shifted, p, true))
  await assert.rejects(readBackup(file(swapped)))
  await assert.rejects(readBackup(file({ ...saved, protocol: { ...w, api: api + '/' } })))
  await assert.rejects(readBackup(file({ ...saved, grant: true })))
  await assert.rejects(
    readBackup(file({ ...saved, protocol: { ...w, boxes: [...w.boxes, w.boxes[0]] } })),
  )
  await assert.rejects(readBackup(file({ ...saved, ordinary: w.boxes[0] })))
  await assert.rejects(readBackup(file('a'.repeat(32768))))
  await assert.rejects(createBundle(p, p, 719))
  await assert.rejects(createBundle(p, p, 5041))
})
test('legacy passwords checked separately, original addresses and all four role keys survive upgrade and password rotation', async () => {
  const a = password(),
    b = password(),
    p = password(),
    q = password()
  const seed = crypto.getRandomValues(new Uint8Array(32))
  const ordinary = await protect(seed, a)
  seed.fill(0)
  const protocol = await createWallet(b, b, 2160)
  const both = { ordinary, protocol }
  assert.deepEqual(await readBackup(file(ordinary)), ordinary)
  await assert.rejects(migrateBundle(both, b, b, p, p, 1440))
  await assert.rejects(migrateBundle(both, a, a, p, p, 1440))
  await assert.rejects(migrateBundle(both, a, b, p, q, 1440))
  const merged = await migrateBundle(both, a, b, p, p, 1440)
  await verify(merged, p)
  await assert.rejects(changePassword(merged, b, q, q))
  const next = await changePassword(merged, p, q, q)
  await verify(next, q)
  await assert.rejects(verify(next, p))
  await assert.rejects(unlockProtocol(next, b, true))
  assert.equal(next.ordinary.address, ordinary.address)
  assert.deepEqual(next.protocol.keys, protocol.keys)
  for (const [i, v] of protocol.boxes.entries()) {
    assert.equal(next.protocol.boxes[i].address, v.address)
    assert.notEqual(next.protocol.boxes[i].ciphertext, v.ciphertext)
    const old = await open(v, b)
    const changed =
      i === 0 || i === 3
        ? await unlockProtocol(next, q, i === 3)
        : await open(next.protocol.boxes[i], q)
    try {
      assert.ok(changed.every((x, j) => x === old[j]))
    } finally {
      old.fill(0)
      changed.fill(0)
    }
  }
  const justNormal = await migrateBundle({ ordinary }, a, '', p, p, 720)
  assert.equal(justNormal.ordinary.address, ordinary.address)
  assert.equal(justNormal.protocol.keys.account.delay, 720)
  const justProtocol = await migrateBundle({ protocol }, '', b, p, p, 1440)
  assert.deepEqual(justProtocol.protocol.keys, protocol.keys)
  assert.notEqual(justProtocol.ordinary.address, ordinary.address)
  await verify(justNormal, p)
  await verify(justProtocol, p)
  await assert.rejects(migrateBundle({}, a, b, p, p, 1440))
})
test('commit is guarded, leaves legacy and journal untouched, never trusts stale authorizations or rolls back after corruption', async () => {
  const p = password(),
    s = await createBundle(p, p, 1440)
  const origin = 'http://127.0.0.1:4178',
    key = authKey(origin)
  const grant = {
    address: address(s.protocol.keys.account),
    api,
    status: 'unregistered',
    did: null,
  }
  const data: Record<string, any> = {
    vault: s.ordinary,
    protocolWallet: s.protocol,
    [key]: grant,
    journal: 'untouched',
  }
  let commits = 0
  Object.assign(globalThis, {
    chrome: {
      storage: {
        local: {
          get: async (keys: string[]) =>
            Object.fromEntries(
              keys.filter((k) => k in data).map((k) => [k, structuredClone(data[k])]),
            ),
          set: async (v: object) => {
            Object.assign(data, structuredClone(v))
            commits++
          },
        },
      },
    },
  })
  Object.defineProperty(navigator, 'locks', {
    value: { request: async (_: string, cb: () => Promise<void>) => cb() },
    configurable: true,
  })
  const legacy = await inventory()
  assert.equal(await wallet(), undefined)
  await assert.rejects(
    saveBundle(s, legacy, () => {
      throw Error('cancel')
    }),
  )
  assert.equal(commits, 0)
  await saveBundle(s, legacy)
  await assert.rejects(saveBundle(s, legacy))
  assert.equal(commits, 1)
  assert.deepEqual(await wallet(), s.protocol)
  assert.equal(await grantFor(origin), undefined)
  data[key] = { ...grant, epoch: data.unifiedEpoch }
  assert.ok(await grantFor(origin))
  assert.equal(await grantFor('http://127.0.0.1:4179'), undefined)
  assert.equal(data.journal, 'untouched')
  assert.deepEqual(data.vault, legacy.ordinary)
  assert.deepEqual(data.protocolWallet, legacy.protocol)
  data.unifiedWallet = null
  await assert.rejects(inventory())
  delete data.unifiedWallet
  data.protocolWallet = null
  await assert.rejects(inventory())
})
