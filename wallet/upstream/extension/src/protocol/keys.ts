// 钥匙生成、密码保管及消息与交易签名隔离需独立专家审查。
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js'
import {
  hexToBytes as decode,
  bytesToHex as hex,
  concatBytes as join,
} from '@noble/hashes/utils.js'
import { protect, open, passwordPolicy } from '../vault'
import { keyHash, requireOk, inspect, type Keys, type RequestV1 } from './check'
import type { Wallet } from './state'

function withPair<T>(seed: Uint8Array, fn: (pub: string, secret: Uint8Array) => T) {
  const keys = ml_dsa44.keygen(seed)
  try {
    return fn('01' + hex(keys.publicKey), keys.secretKey)
  } finally {
    keys.secretKey.fill(0)
  }
}
export async function createWallet(pass: string, repeat: string, delay: number): Promise<Wallet> {
  passwordPolicy(pass, repeat)
  requireOk(Number.isSafeInteger(delay) && delay >= 720 && delay <= 5040, 'INVALID')
  const boxes = [],
    pubs: string[] = []
  for (let i = 0; i < 4; i++) {
    const seed = crypto.getRandomValues(new Uint8Array(32))
    try {
      pubs.push(withPair(seed, (pub) => pub))
      boxes.push(await protect(seed, pass))
    } finally {
      seed.fill(0)
    }
  }
  requireOk(new Set(pubs.map(keyHash)).size === 4, 'IDENTITY')
  const keys = {
    account: { keys: pubs.slice(0, 3).map(keyHash), delay },
    publicKey: pubs[0],
    refundPublicKey: pubs[3],
  }
  return { keys, boxes, api: __API__ }
}
export async function unlock(w: Wallet, pass: string, refund: boolean) {
  const seed = await open(w.boxes[refund ? 3 : 0], pass)
  try {
    requireOk(
      withPair(seed, (pub) => pub) === (refund ? w.keys.refundPublicKey : w.keys.publicKey),
      'IDENTITY',
    )
    return seed
  } catch (e) {
    seed.fill(0)
    throw e
  }
}
// Only accepts a complete request. Reconstruct the message or transaction again
// immediately before signing. Different contexts prohibit cross-domain reuse.
export function signRequest(
  seed: Uint8Array,
  req: RequestV1,
  keys: Keys,
  height: number,
  origin: string,
  confirmed: string,
) {
  const { digest } = inspect(req, keys, height, origin)
  requireOk(confirmed === digest)
  const msg = req.action === 'signMessage'
  const context = new TextEncoder().encode(
    msg ? 'XCHAIN-web-xctest2-msg-v1' : 'XCHAIN-xctest2-tx-v1',
  )
  return withPair(seed, (publicKey, secret) => {
    requireOk(
      publicKey === (req.action === 'signRefund' ? keys.refundPublicKey : keys.publicKey),
      'IDENTITY',
    )
    const body = decode(digest)
    const sig = ml_dsa44.sign(body, secret, { context })
    requireOk(
      sig.length === 2420 && ml_dsa44.verify(sig, body, decode(publicKey.slice(2)), { context }),
    )
    return msg
      ? { publicKey, signature: hex(sig) }
      : { publicKey, signature: hex(join(sig, Uint8Array.of(0x41))), digest }
  })
}
