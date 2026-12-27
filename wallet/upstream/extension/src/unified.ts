import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { open, passwordPolicy, protect, validate, type Vault } from './vault'
import { address, isHex, keyHash, pqAddress, requireOk, shape } from './protocol/check'
import { createWallet, unlock } from './protocol/keys'
import type { Wallet } from './protocol/state'

type Payload = {
  format: 'xchain-unified-v2'
  network: 'xctest2'
  ordinary: Vault
  protocol: Wallet
}
export type Bundle = Payload & { proof: string }
export type Inventory = {
  bundle?: Bundle
  ordinary?: Vault
  protocol?: Wallet
}

// All keys belong to this installation except the independent claimant.
// Never import another party's key, a web grant or an endpoint from a file.
function validateProtocol(w: Wallet) {
  shape(w, 'keys boxes api')
  requireOk(w.api === __API__, 'NETWORK')
  shape(w.keys, 'account publicKey refundPublicKey')
  const { account, publicKey, refundPublicKey } = w.keys
  address(account) // strict account structure, distinct hashes and delay bounds
  const hashes = [...account.keys, keyHashChecked(refundPublicKey)]
  requireOk(keyHashChecked(publicKey) === hashes[0] && new Set(hashes).size === 4, 'IDENTITY')
  requireOk(Array.isArray(w.boxes) && w.boxes.length === 4, 'IDENTITY')
  for (const [i, hash] of hashes.entries())
    requireOk(validate(w.boxes[i]).address === pqAddress(hash), 'IDENTITY')
  return w
}
function keyHashChecked(pub: string) {
  requireOk(isHex(pub, 1313) && pub.startsWith('01'), 'IDENTITY')
  return keyHash(pub)
}
function validateBundle(b: Bundle) {
  shape(b, 'format network ordinary protocol proof')
  requireOk(
    b.format === 'xchain-unified-v2' && b.network === 'xctest2' && isHex(b.proof, 32),
    'INVALID',
  )
  validate(b.ordinary)
  validateProtocol(b.protocol)
  requireOk(!b.protocol.boxes.some((v) => v.address === b.ordinary.address), 'IDENTITY')
  return b
}

// Stable over JSON formatting and chrome.storage property ordering. Only
// strictly validated records and arrays of the fixed schema reach this code.
function canonical(value: unknown) {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  )
}
const enc = new TextEncoder()
// Bind role order, recovery parameters, public data, network and all five
// encrypted records. A site signature need only open its own key.
async function authenticationKey(pass: string, ordinary: Vault) {
  const bytes = enc.encode(pass)
  try {
    const input = await crypto.subtle.importKey('raw', bytes, 'PBKDF2', false, ['deriveKey'])
    return await crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        hash: 'SHA-256',
        iterations: ordinary.iterations,
        salt: enc.encode('xchain-unified-v2|xctest2|manifest|' + ordinary.salt),
      },
      input,
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      false,
      ['sign', 'verify'],
    )
  } finally {
    bytes.fill(0)
  }
}
async function bind(ordinary: Vault, protocol: Wallet, pass: string): Promise<Bundle> {
  const data: Payload = {
    format: 'xchain-unified-v2',
    network: 'xctest2',
    ordinary,
    protocol,
  }
  const key = await authenticationKey(pass, ordinary)
  const proof = bytesToHex(
    new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(canonical(data)))),
  )
  return validateBundle({ ...data, proof })
}
async function authenticate(bundle: Bundle, pass: string) {
  const { proof, ...data } = validateBundle(bundle)
  const key = await authenticationKey(pass, data.ordinary)
  if (
    !(await crypto.subtle.verify(
      'HMAC',
      key,
      new Uint8Array(hexToBytes(proof)),
      enc.encode(canonical(data)),
    ))
  )
    throw Error('钱包密码错误或备份已损坏，请检查后重试')
}
export async function inventory(): Promise<Inventory> {
  const data = await chrome.storage.local.get([
    'unifiedWallet',
    'unifiedEpoch',
    'vault',
    'protocolWallet',
  ])
  if (Object.hasOwn(data, 'unifiedWallet')) {
    requireOk(typeof data.unifiedEpoch === 'string' && data.unifiedEpoch.length === 36, 'INVALID')
    return { bundle: validateBundle(data.unifiedWallet) }
  }
  // A partial v2 record must never expose an older copy as the active wallet.
  requireOk(!Object.hasOwn(data, 'unifiedEpoch'), 'INVALID')
  const found: Inventory = {}
  if (Object.hasOwn(data, 'vault')) found.ordinary = validate(data.vault)
  if (Object.hasOwn(data, 'protocolWallet')) found.protocol = validateProtocol(data.protocolWallet)
  return found
}
async function ordinaryKey(pass: string) {
  const seed = crypto.getRandomValues(new Uint8Array(32))
  try {
    return await protect(seed, pass)
  } finally {
    seed.fill(0)
  }
}
export async function createBundle(pass: string, repeat: string, delay: number) {
  passwordPolicy(pass, repeat)
  const protocol = await createWallet(pass, repeat, delay)
  return bind(await ordinaryKey(pass), protocol, pass)
}
async function rewrap(v: Vault, old: string, next: string) {
  const seed = await open(v, old)
  try {
    return await protect(seed, next)
  } finally {
    seed.fill(0)
  }
}
export async function migrateBundle(
  source: Inventory,
  oldOrdinary: string,
  oldProtocol: string,
  pass: string,
  repeat: string,
  delay: number,
) {
  passwordPolicy(pass, repeat)
  requireOk(!source.bundle && !!(source.ordinary || source.protocol), 'INVALID')
  const legacy = source.protocol && validateProtocol(source.protocol)
  const ordinary = source.ordinary
    ? await rewrap(source.ordinary, oldOrdinary, pass)
    : await ordinaryKey(pass)
  if (!legacy) return bind(ordinary, await createWallet(pass, repeat, delay), pass)
  const boxes: Vault[] = []
  for (const v of legacy.boxes) boxes.push(await rewrap(v, oldProtocol, pass))
  return bind(ordinary, { api: legacy.api, keys: structuredClone(legacy.keys), boxes }, pass)
}
export async function changePassword(b: Bundle, old: string, pass: string, repeat: string) {
  passwordPolicy(pass, repeat)
  await authenticate(b, old)
  return migrateBundle(
    { ordinary: b.ordinary, protocol: b.protocol },
    old,
    old,
    pass,
    repeat,
    b.protocol.keys.account.delay,
  )
}
// Routine unlock never decrypts backup, recovery or refund keys.
export async function unlockOrdinary(b: Bundle, pass: string) {
  await authenticate(b, pass)
  return open(b.ordinary, pass)
}
export async function openBundle(b: Bundle, pass: string) {
  await authenticate(b, pass)
  // Before committing a restore, check each box against its declared role.
  // open() derives and verifies the actual key's address. Never retain the
  // backup or recovery secret alongside the active ordinary session.
  for (const v of b.protocol.boxes) (await open(v, pass)).fill(0)
  return open(b.ordinary, pass)
}
export async function unlockProtocol(b: Bundle, pass: string, refund: boolean) {
  await authenticate(b, pass)
  return unlock(b.protocol, pass, refund)
}
function unchanged(current: Inventory, expected: Inventory) {
  if (canonical(current) !== canonical(expected)) throw Error('钱包已在另一窗口更新，请重新打开')
}
export async function saveBundle(b: Bundle, expected: Inventory, guard?: () => void) {
  validateBundle(b)
  const ordinary = expected.bundle?.ordinary ?? expected.ordinary
  const protocol = expected.bundle?.protocol ?? expected.protocol
  requireOk(
    (!ordinary || ordinary.address === b.ordinary.address) &&
      (!protocol || canonical(protocol.keys) === canonical(b.protocol.keys)),
    'IDENTITY',
  )
  await navigator.locks.request('xchain-vault', async () => {
    unchanged(await inventory(), expected)
    guard?.()
    // One atomic write. Leave legacy encrypted records and the local sending
    // journal untouched. Authorizations never travel in a backup.
    await chrome.storage.local.set({
      unifiedWallet: b,
      unifiedEpoch: crypto.randomUUID(),
    })
  })
}
export async function readBackup(file: File): Promise<Bundle | Vault> {
  if (!file.size || file.size > 32768) throw Error('备份文件大小异常')
  try {
    const parsed = JSON.parse(await file.text())
    return parsed?.format === 'xchain-unified-v2' ? validateBundle(parsed) : validate(parsed)
  } catch {
    throw Error('请使用当前网络的通用钱包备份或旧版普通钱包加密备份')
  }
}
export async function downloadBundle(b: Bundle, pass: string, guard?: () => void) {
  ;(await openBundle(b, pass)).fill(0)
  await navigator.locks.request('xchain-vault', async () => {
    unchanged(await inventory(), { bundle: b })
    guard?.()
    const url = URL.createObjectURL(new Blob([JSON.stringify(b)], { type: 'application/json' }))
    try {
      const link = document.createElement('a')
      link.href = url
      link.download = 'xChain-' + b.ordinary.address.slice(-8) + '-v2.json'
      link.click()
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 30000)
    }
  })
}
