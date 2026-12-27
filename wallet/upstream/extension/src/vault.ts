import { addressFor, validateAddress } from './core'

const VERSION = 'xchain-rc2-encrypted-v1'
const iterations = 600000
const text = new TextEncoder()
const { subtle } = crypto
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const decode = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
export type Vault = {
  format: typeof VERSION
  network: 'xctest2'
  address: string
  kdf: 'PBKDF2-SHA256'
  iterations: number
  salt: string
  iv: string
  ciphertext: string
}
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n))
const context = (address: string) => text.encode(VERSION + '|xctest2|' + address)
export function passwordPolicy(pass: string, repeat: string) {
  if (pass.length < 12 || pass.trim().length < 12) throw Error('钱包密码至少需要 12 个字符')
  if (pass !== repeat) throw Error('两次输入的密码不一致')
}
async function derive(pass: string, salt: Uint8Array<ArrayBuffer>) {
  const bytes = text.encode(pass)
  try {
    const key = await subtle.importKey('raw', bytes, 'PBKDF2', false, ['deriveKey'])
    return await subtle.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
      key,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    )
  } finally {
    bytes.fill(0)
  }
}
export async function protect(seed: Uint8Array, pass: string): Promise<Vault> {
  const address = addressFor(seed),
    salt = random(16),
    iv = random(12)
  const key = await derive(pass, salt)
  const ciphertext = new Uint8Array(
    await subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: context(address) },
      key,
      new Uint8Array(seed),
    ),
  )
  return {
    format: VERSION,
    network: 'xctest2',
    address,
    kdf: 'PBKDF2-SHA256',
    iterations,
    salt: encode(salt),
    iv: encode(iv),
    ciphertext: encode(ciphertext),
  }
}
function valid64(s: unknown, n: number) {
  return typeof s === 'string' && s.length < 100 && decode(s).length === n && encode(decode(s)) === s
}
export function validate(v: Vault): Vault {
  try {
    if (
      v &&
      v.format === VERSION &&
      v.network === 'xctest2' &&
      typeof v.address === 'string' &&
      validateAddress(v.address) &&
      v.kdf === 'PBKDF2-SHA256' &&
      v.iterations === iterations &&
      valid64(v.salt, 16) &&
      valid64(v.iv, 12) &&
      valid64(v.ciphertext, 48) &&
      Object.keys(v).sort().join(',') === 'address,ciphertext,format,iterations,iv,kdf,network,salt'
    )
      return v
  } catch {
    /* malformed data */
  }
  throw Error('备份格式不正确，请选择 RC2 钱包的加密文件')
}
export async function restoreFile(f: File) {
  if (f.size > 4096) throw Error('备份文件大小异常')
  try {
    return validate(JSON.parse(await f.text()))
  } catch {
    throw Error('无法读取备份，请选择 RC2 钱包的加密文件')
  }
}
export async function open(v: Vault, pass: string) {
  validate(v)
  try {
    const key = await derive(pass, decode(v.salt))
    const seed = new Uint8Array(
      await subtle.decrypt(
        { name: 'AES-GCM', iv: decode(v.iv), additionalData: context(v.address) },
        key,
        decode(v.ciphertext),
      ),
    )
    if (addressFor(seed) !== v.address) {
      seed.fill(0)
      throw Error()
    }
    return seed
  } catch {
    throw Error('密码错误或备份已损坏，请检查后重试')
  }
}
export async function saveVault(next: Vault, previous?: Vault) {
  await navigator.locks.request('xchain-vault', async () => {
    const { vault } = await chrome.storage.local.get('vault')
    if (vault?.ciphertext !== previous?.ciphertext) throw Error('钱包已在另一窗口更新，请重新打开')
    await chrome.storage.local.set({ vault: next })
  })
}
export function download(v: Vault) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(validate(v), null, 2)], { type: 'application/json' }),
  )
  const a = document.createElement('a')
  a.href = url
  a.download = 'xChain-RC2-' + v.address.slice(-8) + '.json'
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}
// Keep the v1.0.1 derivation and associated data for previously signed, pending payments.
async function journalKey(seed: Uint8Array) {
  const k = await subtle.importKey('raw', new Uint8Array(seed), 'HKDF', false, ['deriveKey'])
  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: text.encode(chrome.runtime.id),
      info: text.encode('xchain-gateway/v1'),
    },
    k,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}
// Persist only encrypted signed bytes for an interrupted send. Authenticate the
// visible recipient, txid and totals as metadata before any manual resubmission.
import type { DraftRecord } from './api'
type Transfer = Omit<DraftRecord, 'sealed'>
function note(v: Transfer) {
  return text.encode(JSON.stringify([__API__, v.txid, v.to, v.amount, v.fee, v.time]))
}
// Exact JSON byte prefix from the 1.0.1 and 1.1.0 team manifests. This is
// authenticated metadata for decryption only, never a request destination.
function legacyTeamNote(v: Transfer) {
  const prefix = decode(
    'WyJodHRwczovL3NvYS1pbmZsdWVuY2VkLWluY2x1c2lvbi1jcmVhdHVyZXMudHJ5Y2xvdWRmbGFyZS5jb20iLA==',
  )
  const fields = text.encode(JSON.stringify([v.txid, v.to, v.amount, v.fee, v.time]).slice(1))
  const aad = new Uint8Array(prefix.length + fields.length)
  aad.set(prefix)
  aad.set(fields, prefix.length)
  return aad
}
export async function pack(seed: Uint8Array, v: Transfer, raw: string): Promise<DraftRecord> {
  const iv = random(12)
  const body = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: note(v) },
    await journalKey(seed),
    text.encode(raw),
  )
  // Avoid an argument-length limit on larger native transactions.
  const parts = new Uint8Array(body)
  let ciphertext = ''
  for (let i = 0; i < parts.length; i += 12000) ciphertext += encode(parts.subarray(i, i + 12000))
  return { ...v, sealed: { iv: encode(iv), ciphertext } }
}
export async function unpack(seed: Uint8Array, v: DraftRecord) {
  const key = await journalKey(seed)
  const iv = decode(v.sealed.iv)
  const ciphertext = decode(v.sealed.ciphertext)
  const decrypt = (additionalData: Uint8Array<ArrayBuffer>) =>
    subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, ciphertext)
  try {
    const body = await decrypt(note(v)).catch((e) => {
      if (__LAB__ || e?.name !== 'OperationError') throw e
      return decrypt(legacyTeamNote(v))
    })
    return { raw: new TextDecoder().decode(body), txid: v.txid }
  } catch {
    throw Error('无法核验这笔原交易。请保留原浏览器配置和交易编号，勿重复付款。')
  }
}
