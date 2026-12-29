// Only the fixed RC2 single-payee order template is supported. Reconstruct the
// original script and unsigned transaction locally before asking for a signature.
import { concatBytes as join, bytesToHex as hex, hexToBytes as bytes } from '@noble/hashes/utils.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { address, condition, isHex, keyHash, program, requireOk, shape, type Account,
  type Keys, type RequestV1 } from './protocol/check'
import { schema as purchaseSchema, purchaseKey, type Recovery } from './order-ticket'
import { pack } from './vault'

const genesis = '514f3100cc9c337459762a37d658d8c646fadc1b9aa57a282ab6372f00f24d9e'
const schema = 'xctest2/refund/1'
const hash = (v: Uint8Array) => sha256(sha256(v))
const lock = (v: Uint8Array) => 'aa20' + hex(hash(v)) + '87'
type Signature = { publicKey: string; signature: string }
type Transfer = { raw: string; payment: Parameters<typeof condition>[0] }
type Ticket = {
  schema: string; genesis: string; lockTxId: string; accounts: [Account, Account]
  payment: [number, string, string, string, string, [[number,string]], number, 6, 36]
}

function little(value: number, length: number) {
  const data = new Uint8Array(8)
  new DataView(data.buffer).setBigUint64(0, BigInt(value), true)
  return data.slice(0,length)
}

// Both signatures and the RC2 redeem program use PUSHDATA2 in these templates.
export function signed(raw: string, result: Signature, redeem: Uint8Array) {
  const tx = bytes(raw)
  requireOk(tx[4] === 1 && tx[41] === 0 && isHex(result.signature,2421) && isHex(result.publicKey,1313))
  function push(x: Uint8Array) {
    requireOk(x.length > 255 && x.length < 65536)
    return join(Uint8Array.of(77), little(x.length,2), x)
  }
  const proof = join(push(bytes(result.signature)), push(bytes(result.publicKey)), Uint8Array.of(0), push(redeem))
  const data = join(tx.slice(0,41), Uint8Array.of(253), little(proof.length,2), proof, tx.slice(42))
  return { raw: hex(data), txid: hex(hash(data).reverse()) }
}

// Persist before returning the signed lock to the site. An approved lock may
// never reach a block, so this encrypted local copy alone never authorizes a refund.
export async function rememberLock(req: RequestV1, result: Signature, seed: Uint8Array, recovery?: Recovery) {
  requireOk(req.action === 'signLock')
  const { raw, payment: p } = req.params as Transfer
  const { txid } = signed(raw, result, program(p.refundAccount))
  const ticket: Ticket = {
    schema, genesis, lockTxId: txid, accounts: [p.refundAccount, p.sellerAccount],
    payment: [p.block, p.claimant, p.refundKey, lock(program(p.refundAccount)), p.secretHash,
      [[p.amount, lock(program(p.sellerAccount))]], p.fee, p.wait, p.margin],
  }
  const record = await pack(seed, { txid, to: schema, amount: 0, fee: 0, time: Date.now() }, JSON.stringify(ticket))
  const purchase = recovery && await pack(seed, { txid, to: purchaseSchema, amount: 0, fee: 0, time: record.time },
    JSON.stringify({ ticket, recovery }))
  await chrome.storage.local.set({ ['refund.lock.' + txid]: record, ...(purchase ? { [purchaseKey(txid)]: purchase } : {}) })
  return purchase
}

export function refundPlan(ticket: Ticket, expected: string, keys: Keys) {
  shape(ticket,'schema genesis lockTxId accounts payment')
  requireOk(ticket.schema === schema && ticket.genesis === genesis,'NETWORK')
  requireOk(isHex(expected,32) && expected !== '0'.repeat(64) && ticket.lockTxId === expected)
  requireOk(Array.isArray(ticket.accounts) && ticket.accounts.length === 2 &&
    Array.isArray(ticket.payment) && ticket.payment.length === 9,'INVALID')
  const [refundAccount, sellerAccount] = ticket.accounts
  const [block, claimant, refundKey, destination, secretHash, outputs, fee, wait, margin] = ticket.payment
  requireOk(Array.isArray(outputs) && outputs.length === 1 &&
    Array.isArray(outputs[0]) && outputs[0].length === 2,'INVALID')
  const [[amount, seller]] = outputs
  requireOk(keyHash(keys.refundPublicKey) === refundKey,'IDENTITY')
  requireOk(lock(program(refundAccount)) === destination && lock(program(sellerAccount)) === seller)
  const payment = { block, claimant, refundKey, refundAccount, sellerAccount, amount, fee, secretHash, wait, margin }
  const redeem = condition(payment)
  const raw = hex(join(bytes('0200000001'), bytes(expected).reverse(), bytes('0000000000feffffff01'),
    little(amount,8), Uint8Array.of(35), bytes(destination), little(block + margin,4)))
  const prevout = { amount: amount + fee, script: lock(redeem) }
  const req: RequestV1 = { v: 1, action: 'signRefund', id: crypto.randomUUID().replaceAll('-',''),
    network: 'xctest2', params: { raw, prevout, payment } }
  return { req, raw, redeem, payment, expected, destination: address(refundAccount) }
}
