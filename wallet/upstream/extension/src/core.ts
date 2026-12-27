/** xChain RC2 xctest2 • native coin, version 2. quote/sign retain their P2PQH-only API. */
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js'

export type Coin = { txid: string; vout: number; amount: number; script: string }
export type Quote = { inputs: Coin[]; to: string; amount: number; fee: number; change: number }

const PREFIX = 'xctesttwo'
const CONTEXT = new TextEncoder().encode('XCHAIN-xctest2-tx-v1')
const ALPHABET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const GENERATORS = [0x98f2bc8e61n, 0x79b76d99e2n, 0xf33e5fb3c4n, 0xae2eabe2a8n, 0x1e4f43e470n]
const ADDRESS_TYPE = (4 << 3) | 3 // P2PQH with a 32-byte hash
const MAX_MONEY = 21_000_000 * 100_000_000
export const MAX_BYTES = 100_000
const ALL_FORKID = 0x41
const bytes = Uint8Array.of.bind(Uint8Array)
const hash256 = (raw: Uint8Array) => sha256(sha256(raw))

function checksum(data: number[]): bigint {
  let acc = 1n
  for (const digit of [...Array.from(PREFIX, (c) => c.charCodeAt(0) & 31), 0, ...data]) {
    const carry = Number(acc >> 35n)
    acc = ((acc & 0x07ffffffffn) << 5n) ^ BigInt(digit)
    GENERATORS.forEach((g, i) => {
      if (carry & (1 << i)) acc ^= g
    })
  }
  return acc ^ 1n
}

function encodeAddress(pub: Uint8Array): string {
  return encodeDigest(sha256(pub), ADDRESS_TYPE)
}
export function encodeDigest(digest: Uint8Array, type: number): string {
  if (digest.length !== 32 || (type !== 11 && type !== ADDRESS_TYPE)) throw Error('地址类型不符')
  // Exactly 33 bytes expanded to 53 five-bit digits, including one zero pad bit.
  const packed = BigInt('0x' + bytesToHex(concatBytes(bytes(type), digest))) << 1n
  const data = Array.from({ length: 53 }, (_, i) => Number((packed >> BigInt(260 - 5 * i)) & 31n))
  const sum = checksum([...data, ...Array(8).fill(0)])
  for (let i = 35n; i >= 0n; i -= 5n) data.push(Number((sum >> i) & 31n))
  return PREFIX + ':' + data.map((n) => ALPHABET[n]).join('')
}

export function lockingScript(address: string): Uint8Array {
  const error = '请填写完整的 xctesttwo: 普通币收款地址，并核对校验码。'
  if (
    typeof address !== 'string' ||
    address.length !== PREFIX.length + 1 + 61 ||
    !/^[a-zA-Z0-9:]+$/.test(address) ||
    (address !== address.toLowerCase() && address !== address.toUpperCase())
  )
    throw new Error(error)
  const lower = address.toLowerCase()
  if (!lower.startsWith(PREFIX + ':')) throw new Error(error)
  const digits = Array.from(lower.slice(PREFIX.length + 1), (c) => ALPHABET.indexOf(c))
  if (digits.includes(-1) || checksum(digits) !== 0n || digits[52]! & 1) throw new Error(error)
  const data = digits.slice(0, 53).reduce((acc, d) => (acc << 5n) | BigInt(d), 0n) >> 1n
  if (data >> 256n !== BigInt(ADDRESS_TYPE)) throw new Error(error)
  const hash = hexToBytes(data.toString(16).padStart(66, '0').slice(2))
  return concatBytes(bytes(0x76, 0xa8, 0x20), hash, bytes(0x88, 0xbd))
}

export function validateAddress(address: string): boolean {
  try {
    lockingScript(address)
    return true
  } catch {
    return false
  }
}

export function withKey<T>(seed: Uint8Array, run: (pub: Uint8Array, secret: Uint8Array) => T): T {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new Error('钱包种子须为 32 字节。')
  const copy = Uint8Array.from(seed)
  try {
    const pair = ml_dsa44.keygen(copy)
    try {
      return run(concatBytes(bytes(1), pair.publicKey), pair.secretKey)
    } finally {
      pair.secretKey.fill(0)
    }
  } finally {
    copy.fill(0)
  }
}

export function addressFor(seed: Uint8Array): string {
  return withKey(seed, (pub) => encodeAddress(pub))
}

// Each native input pushes a 2421-byte signature and a 1313-byte public key.
// Both pushes use PUSHDATA2 (3 bytes). The resulting script has a 3-byte size.
export const INPUT_BYTES = 36 + 3 + (3 + 2421) + (3 + 1313) + 4
const OUTPUT_BYTES = 8 + 1 + 37
const MAX_INPUTS = Math.floor((MAX_BYTES - 10 - 2 * OUTPUT_BYTES) / INPUT_BYTES)
const size = (inputs: number, outputs: number) => 10 + INPUT_BYTES * inputs + OUTPUT_BYTES * outputs
export const positive = (n: number, max = MAX_MONEY) => Number.isSafeInteger(n) && n > 0 && n <= max

export function verifiedPool(
  allowed: string[],
  coins: Coin[],
  amount: number,
  feePerKb: number,
  dust: number,
) {
  // Match the RC2 gateway policy locally. An inflated dust value must never
  // silently move the whole change output into the fee.
  if (!positive(feePerKb, 100_000) || feePerKb < 1000 || dust !== INPUT_BYTES + OUTPUT_BYTES) {
    throw new Error('费率或最小输出金额与 RC2 不符，请刷新。')
  }
  if (!positive(amount)) throw new Error('转账金额必须为有效的正整数最小单位。')
  if (amount < dust) throw new Error('转账金额低于网络最小输出金额。')
  if (!Array.isArray(coins)) throw new Error('可用余额数据无效，请刷新。')

  const seen = new Set<string>()
  const pool: Coin[] = []
  for (const coin of coins) {
    if (
      !coin ||
      typeof coin.txid !== 'string' ||
      !/^[0-9a-fA-F]{64}$/.test(coin.txid) ||
      !Number.isSafeInteger(coin.vout) ||
      coin.vout < 0 ||
      coin.vout > 0xffffffff ||
      !positive(coin.amount) ||
      typeof coin.script !== 'string' ||
      !allowed.includes(coin.script.toLowerCase()) ||
      ('token' in coin && coin.token != null) ||
      ('tokenData' in coin && coin.tokenData != null)
    ) {
      throw new Error('输入不属于本钱包或不是有效的普通币，请刷新核对。')
    }
    const txid = coin.txid.toLowerCase()
    const id = txid + ':' + coin.vout
    if (seen.has(id)) throw new Error('发现重复输入，请刷新核对。')
    seen.add(id)
    pool.push(
      Object.freeze({
        txid,
        vout: coin.vout,
        amount: coin.amount,
        script: coin.script.toLowerCase(),
      }),
    )
  }
  pool.sort((a, b) => b.amount - a.amount)
  return pool
}

// Never sign a deserialized draft supplied by the network or a page. All fields
// shown to the user are the same frozen values consumed at signing time.
const drafts = new WeakSet<Quote>()

export function quote(
  from: string,
  coins: Coin[],
  to: string,
  amount: number,
  feePerKb: number,
  dust: number,
): Quote {
  const own = bytesToHex(lockingScript(from))
  lockingScript(to)
  if (to.toLowerCase() === from.toLowerCase()) throw new Error('请使用另一个钱包的收款地址。')
  const pool = verifiedPool([own], coins, amount, feePerKb, dust)
  const selected: Coin[] = []
  let total = 0
  for (const coin of pool) {
    if (selected.length === MAX_INPUTS) throw new Error('单笔输入过多，请分批转账。')
    selected.push(coin)
    total += coin.amount
    if (!positive(total)) throw new Error('输入总额超出网络限制。')
    const remaining = total - amount
    if (remaining < Math.ceil((size(selected.length, 1) * feePerKb) / 1000)) continue
    const afterFee = remaining - Math.ceil((size(selected.length, 2) * feePerKb) / 1000)
    // A sub-dust remainder is included in the exact fee displayed for approval.
    const change = afterFee >= dust ? afterFee : 0
    Object.freeze(selected)
    const q = Object.freeze({
      inputs: selected,
      to: to.toLowerCase(),
      amount,
      fee: remaining - change,
      change,
    })
    drafts.add(q)
    return q
  }
  throw new Error('可用余额不足以支付转账金额及手续费。')
}

function u32(n: number): Uint8Array {
  return bytes(n, n >>> 8, n >>> 16, n >>> 24)
}
function u64(n: number): Uint8Array {
  const result = new Uint8Array(8)
  new DataView(result.buffer).setBigUint64(0, BigInt(n), true)
  return result
}
// The signature, public key and optional account program each fit PUSHDATA2.
const le16 = (n: number) => bytes(n, n >>> 8)
const push = (data: Uint8Array) => concatBytes(bytes(0x4d), le16(data.length), data)
const blob = (data: Uint8Array) =>
  concatBytes(
    data.length < 253 ? bytes(data.length) : concatBytes(bytes(0xfd), le16(data.length)),
    data,
  )
export const output = (amount: number, script: Uint8Array) => concatBytes(u64(amount), blob(script))

export function sign(seed: Uint8Array, q: Quote): { raw: string; txid: string } {
  if (!drafts.has(q)) throw new Error('报价已失效，请重新核对转账内容。')
  return withKey(seed, (pub, secret) => {
    const own = lockingScript(encodeAddress(pub))
    if (q.inputs.some((c) => c.script !== bytesToHex(own)))
      throw new Error('签名钱包与付款地址不符。')
    const outputs = [output(q.amount, lockingScript(q.to))]
    if (q.change) outputs.push(output(q.change, own))
    const tx = assemble(q, outputs, size(q.inputs.length, outputs.length), () => ({ pub, secret }))
    drafts.delete(q)
    return tx
  })
}

// Shared native serializer. The calling wallet supplies the corresponding
// local key pair only after checking ownership of its immutable quote.
export function assemble(
  q: Quote,
  outputs: Uint8Array[],
  expectedSize: number,
  keyFor: (coin: Coin) => { pub: Uint8Array; secret: Uint8Array; redeem?: Uint8Array },
) {
  const total = q.inputs.reduce((sum, c) => sum + c.amount, 0)
  if (total - q.amount - q.change !== q.fee) throw new Error('手续费与报价不符，请重新核对。')

  const version = u32(2),
    sequence = u32(0xffffffff),
    locktime = u32(0)
  const outpoints = q.inputs.map((c) => concatBytes(hexToBytes(c.txid).reverse(), u32(c.vout)))
  const prefix = concatBytes(
    version,
    hash256(concatBytes(...outpoints)),
    hash256(concatBytes(...q.inputs.map(() => sequence))),
  )
  const suffix = concatBytes(sequence, hash256(concatBytes(...outputs)), locktime, u32(ALL_FORKID))
  const inputs = q.inputs.map((c, i) => {
    const point = outpoints[i]!
    const { pub, secret, redeem } = keyFor(c)
    const own = redeem ?? lockingScript(encodeAddress(pub))
    const digest = hash256(concatBytes(prefix, point, blob(own), u64(c.amount), suffix))
    const sig = ml_dsa44.sign(digest, secret, { context: CONTEXT })
    if (!ml_dsa44.verify(sig, digest, pub.subarray(1), { context: CONTEXT })) {
      throw new Error('本地验签失败，已停止转账。')
    }
    const proof = concatBytes(push(concatBytes(sig, bytes(ALL_FORKID))), push(pub))
    const unlock = redeem ? concatBytes(proof, bytes(0), push(redeem)) : proof
    return concatBytes(point, blob(unlock), sequence)
  })
  const raw = concatBytes(
    version,
    bytes(inputs.length),
    ...inputs,
    bytes(outputs.length),
    ...outputs,
    locktime,
  )
  if (raw.length !== expectedSize || raw.length > MAX_BYTES) throw new Error('交易大小与报价不符。')
  return { raw: bytesToHex(raw), txid: bytesToHex(hash256(raw).reverse()) }
}
