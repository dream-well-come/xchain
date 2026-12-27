// node --test scripts/qa/test_merged_backup.mjs (Node 22+, installed extension dependencies).
// Stage code only. Wallets, encrypted backups and transfer records stay in memory.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, cp, mkdtemp, rm, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { walletBuilds } from '../../market/community/src/wallet-release.js'

const wallet = fileURLToPath(new URL('../../wallet/', import.meta.url))
const src = join(wallet, 'upstream/extension')
const overlay = join(wallet, 'merged')
const { buildSync } = createRequire(join(src, 'package.json'))('esbuild')
const https = 'https://wallet.xchain-team.workers.dev'
const follower = 'http://127.0.0.1:24972'
const lab = 'http://127.0.0.1:24971'

async function compile() {
  const stage = await mkdtemp(join(tmpdir(), 'web3ai-backup-'))
  try {
    await symlink(join(src, 'node_modules'), join(stage, 'node_modules'), 'dir')
    await cp(join(src, 'src'), join(stage, 'src'), { recursive: true })
    execFileSync('patch', ['-p1', '-F0', '-i', join(overlay, 'team.patch')], { cwd: stage })
    await copyFile(join(overlay, 'routes.ts'), join(stage, 'src/routes.ts'))
    await copyFile(join(overlay, 'vite.config.ts'), join(stage, 'vite.config.ts'))
    const builds = {}
    for (const [name, origin] of Object.entries({ official: https, follower, isolated: lab, merged: follower })) {
      const merged = name === 'merged'
      const root = merged ? stage : src
      // Read the actual Vite bindings in separate modules, avoiding mutable global __API__.
      const config = join(stage, name + '.config.mjs')
      buildSync({
        entryPoints: [join(root, 'vite.config.ts')], outfile: config, bundle: true, format: 'esm',
        platform: 'node', external: ['vite'],
        define: {
          'process.env.WALLET_ORIGIN': JSON.stringify(origin),
          'process.env.FAUCET_ORIGIN': JSON.stringify(origin === https ? 'https://faucet.xchain-team.workers.dev' : ''),
        },
      })
      const { define } = (await import(pathToFileURL(config))).default
      assert.equal(JSON.parse(define.__API__), origin)
      const outfile = join(stage, name + '.mjs')
      const contents = [
        "export * from './unified'",
        "export { addressFor, withKey } from './core'",
        "export { address } from './protocol/check'",
        "export { grantFor, authKey } from './protocol/state'",
        "export { pack, unpack } from './vault'",
        "export { reconcile, transmit, balance } from './api'",
        merged ? "export * from './routes'" : '',
      ].join('\n')
      buildSync({ stdin: { contents, resolveDir: join(root, 'src'), loader: 'ts' },
        outfile, define, platform: 'browser', bundle: true, format: 'esm', target: 'chrome120' })
      builds[name] = await import(pathToFileURL(outfile))
    }
    return builds
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

const { official, follower: old, isolated, merged } = await compile()
const file = value => new File([JSON.stringify(value)], 'synthetic.json')
const flip = value => (value[0] === 'a' ? 'b' : 'a') + value.slice(1)
let storage, networkCalls
beforeEach(t => {
  storage = {}
  networkCalls = 0
  t.mock.method(globalThis, 'fetch', async () => { networkCalls++; throw Error('offline') })
  globalThis.chrome = {
    runtime: { id: walletBuilds.team.id },
    storage: { local: {
      get: async names => Object.fromEntries([names].flat().filter(k => k in storage)
        .map(k => [k, structuredClone(storage[k])])),
      set: async values => Object.assign(storage, structuredClone(values)),
      remove: async name => { delete storage[name] },
    } },
  }
  Object.defineProperty(navigator, 'locks', { configurable: true,
    value: { request: async (_name, callback) => callback() } })
})
afterEach(() => {
  delete globalThis.chrome
  delete navigator.locks
  assert.equal(networkCalls, 0)
})

// Only the next expected request gets a reply. Any replay hits the default
// offline handler and fails the afterEach check, even if the wallet catches it.
const tx = { txid: 'cd'.repeat(32), raw: 'ab'.repeat(100) }
for (const [route, endpoint] of [['remote', https], ['community', 'http://127.0.0.1:4178/api/extension']]) {
  const methods = ['preflight', 'broadcast']
  test(route + ' sends preflight and broadcast only to the selected service', async () => {
    for (const method of methods) {
      fetch.mock.mockImplementationOnce(async () => Response.json({ txid: tx.txid }))
      await merged.transmit(route, method, tx)
      const [url, init] = fetch.mock.calls.at(-1).arguments
      assert.equal(url, endpoint + '/v1/' + method)
      assert.equal(init.method, 'POST')
      assert.equal(init.credentials, 'omit')
      assert.equal(init.redirect, 'error')
      assert.equal(init.cache, 'no-store')
      assert.deepEqual(Object.fromEntries(init.headers), {
        'content-type': 'application/json',
        ...(route === 'community' ? { 'x-web3ai-wallet': '2.2' } : {}),
      })
      assert.deepEqual(JSON.parse(init.body), { raw: tx.raw })
    }
    assert.equal(fetch.mock.callCount(), 2)
  })

  test(route + ' never retries or reroutes failed writes and rejects mismatched transaction IDs', async () => {
    for (const method of methods) {
      for (const [reply, error] of [
        [async () => { throw Error('offline') }, /无法连接/],
        [async () => Response.json({ detail: 'test unavailable' }, { status: 503 }), /test unavailable/],
        [async () => Response.json({ txid: flip(tx.txid) }), /交易编号不一致/],
      ]) {
        const before = fetch.mock.callCount()
        fetch.mock.mockImplementationOnce(reply)
        await assert.rejects(merged.transmit(route, method, tx), error)
        assert.equal(fetch.mock.callCount(), before + 1)
        assert.equal(fetch.mock.calls.at(-1).arguments[0], endpoint + '/v1/' + method)
      }
    }
  })
}

test('remote refuses combined balances before a request can disclose protocol identity', async () => {
  const ordinary = 'xctesttwo:' + 'q'.repeat(61)
  const combined = { account: 'xctesttwo:' + 'p'.repeat(61), daily: 'cd'.repeat(32) }
  await assert.rejects(merged.balance('remote', ordinary, combined), /合并余额只支持本机/)
  assert.equal(fetch.mock.callCount(), 0)
})

async function restore(input, pass) {
  const loaded = await merged.readBackup(file(input))
  const restored = await merged.restoreTeam(loaded, pass)
  const seed = await merged.openBundle(restored, pass)
  try {
    assert.equal(merged.addressFor(seed), input.ordinary.address)
    return restored
  } finally {
    seed.fill(0)
  }
}

for (const [name, build, api, delay] of [['official HTTPS', official, https, 720], ['Follower', old, follower, 5040]]) {
  test(name + ' backup restores all five roles, identity and refund authority, without web grants', async () => {
    const pass = crypto.randomUUID()
    const original = await build.createBundle(pass, pass, delay)
    const restored = await restore(original, pass)
    assert.equal(original.protocol.api, api)
    assert.equal(restored.protocol.api, follower)
    assert.equal(restored.proof === original.proof, api === follower)
    assert.deepEqual(restored.ordinary, original.ordinary)
    assert.deepEqual(restored.protocol.boxes, original.protocol.boxes)
    assert.deepEqual(restored.protocol.keys, original.protocol.keys)
    assert.equal(merged.address(restored.protocol.keys.account), build.address(original.protocol.keys.account))
    for (const refund of [false, true]) {
      const seed = await merged.unlockProtocol(restored, pass, refund)
      try {
        const pub = merged.withKey(seed, key => Buffer.from(key).toString('hex'))
        assert.ok(pub === original.protocol.keys[refund ? 'refundPublicKey' : 'publicKey'])
      } finally {
        seed.fill(0)
      }
    }
    assert.deepEqual(storage, {})
    await merged.saveBundle(restored, {})
    assert.deepEqual((await merged.inventory()).bundle, restored)
    const grant = merged.authKey(merged.market)
    storage[grant] = { api, epoch: storage.unifiedEpoch }
    assert.equal(await merged.grantFor(merged.market), undefined)
    assert.deepEqual(await restore(restored, pass), restored)
  })

  test(name + ' rejects wrong passwords and modified contents before saving', async () => {
    const pass = crypto.randomUUID()
    const original = await build.createBundle(pass, pass, 1440)
    await assert.rejects(restore(original, crypto.randomUUID()), /密码/)
    for (const mutate of [
      b => { b.proof = flip(b.proof) },
      b => { b.protocol.keys.account.delay++ },
      b => { b.protocol.boxes[3].ciphertext = flip(b.protocol.boxes[3].ciphertext) },
      b => { b.protocol.api = api === https ? follower : https },
    ]) {
      const changed = structuredClone(original)
      mutate(changed)
      await assert.rejects(restore(changed, pass), /密码|损坏/)
    }
    await assert.rejects(merged.readBackup(file({ ...original, grant: true })))
    assert.deepEqual(storage, {})
  })
}

test('rejects a valid isolated backup and any endpoint supplied by an untrusted file', async () => {
  const pass = crypto.randomUUID()
  const original = await isolated.createBundle(pass, pass, 1440)
  ;(await isolated.openBundle(original, pass)).fill(0)
  for (const api of [lab, https + '/', 'https://invalid.example', merged.bridge]) {
    const altered = { ...original, protocol: { ...original.protocol, api } }
    await assert.rejects(merged.readBackup(file(altered)))
    await assert.rejects(merged.restoreTeam(altered, pass))
  }
  assert.deepEqual(storage, {})
})

test('legacy pending sends stay on the original service and never switch routes silently', async () => {
  assert.equal(walletBuilds.team.id, walletBuilds.follower.id)
  assert.equal(merged.remote, https)
  assert.equal(await merged.preferredRoute(true), 'community')
  assert.equal(await merged.preferredRoute(false), 'remote')
  const seed = crypto.getRandomValues(new Uint8Array(32))
  const raw = 'ab'.repeat(100)
  const fields = { txid: 'cd'.repeat(32), to: merged.addressFor(seed), amount: 100000, fee: 3885, time: 123 }
  const confirmed = { history: [{ ...fields, state: 'confirmed', confirmations: 1, delta: -103885 }] }
  try {
    const pending = await old.pack(seed, fields, raw)
    assert.equal(pending.route, undefined)
    assert.deepEqual(await merged.unpack(seed, pending), { raw, txid: fields.txid })
    for (const route of ['community', 'remote'])
      await assert.rejects(merged.unpack(seed, { ...pending, route }))
    // Neither official nor isolated journals can be reinterpreted as follower drafts.
    for (const other of [official, isolated])
      await assert.rejects(merged.unpack(seed, await other.pack(seed, fields, raw)))
    for (const route of [undefined, 'community', 'remote']) {
      const from = route ?? 'community'
      const wrong = from === 'community' ? 'remote' : 'community'
      const record = route ? await merged.pack(seed, { ...fields, route }, raw) : pending
      storage = { teamRoute: wrong, sending: record }
      assert.equal(await merged.preferredRoute(true), from)
      await assert.rejects(merged.reconcile(confirmed, wrong), /原服务/)
      assert.equal(storage.sending, record)
      assert.deepEqual(await merged.unpack(seed, record), { raw, txid: fields.txid })
      await assert.rejects(merged.unpack(seed, { ...record, route: wrong }))
      if (route) await assert.rejects(merged.unpack(seed, { ...record, route: undefined }))
      assert.equal(await merged.reconcile(confirmed, from), false)
      assert.equal(storage.sending, undefined)
    }
  } finally {
    seed.fill(0)
  }
})
