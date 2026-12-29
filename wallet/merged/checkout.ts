// A single approval covers exactly one self-funding and one lock spending its first output.
// The only field that cannot be known before funding confirms is the lock height.
import {
  address, authorityRows, checkPaymentTerms, isHex, keyHash, protocolFee, requireOk,
  sameAccount, shape, validateRequest, type PaymentTerms, type RequestV1, type Row, type Snapshot,
} from './protocol/check'
import { checkRecoveryTerms, type Recovery } from './order-ticket'

export type LockPlan = {
  orderId: string
  buyer: string
  seller: string
  termsHash: string
  payment: PaymentTerms
}

export function checkPlan(request: RequestV1, plan: LockPlan, recovery: Recovery, did: string): void {
  validateRequest(request)
  shape(plan, 'orderId buyer seller termsHash payment')
  const { payment: p, termsHash } = plan
  checkPaymentTerms(p)
  const params = request.params
  requireOk('termsHash' in params && params.termsHash === termsHash &&
    isHex(termsHash, 32) && termsHash !== '0'.repeat(64) && p.fee === protocolFee, 'INVALID')
  const order = checkRecoveryTerms(termsHash, p, recovery, did)
  requireOk(plan.buyer === did && order.orderId === plan.orderId && order.seller === plan.seller, 'MISMATCH')
  const funding = p.amount + 2 * protocolFee
  if (request.action === 'fundOrder') {
    requireOk('amount' in params && params.amount === funding)
    return
  }
  requireOk(request.action === 'signLock' && 'payment' in params && params.payment, 'INVALID')
  const actual = params.payment
  requireOk(params.prevout.amount === funding && actual.claimant === p.claimant &&
    actual.refundKey === p.refundKey && sameAccount(actual.refundAccount, p.refundAccount) &&
    sameAccount(actual.sellerAccount, p.sellerAccount) && actual.amount === p.amount &&
    actual.fee === p.fee && actual.secretHash === p.secretHash &&
    actual.wait === p.wait && actual.margin === p.margin)
}

export function planRows(plan: LockPlan, s: Snapshot): Row[] {
  const p = plan.payment
  const refund = keyHash(s.refundPublicKey)
  requireOk(s.status === 'active' && s.did === plan.buyer &&
    sameAccount(s.account, p.refundAccount) && s.account.keys[0] === keyHash(s.publicKey) &&
    refund === p.refundKey, 'IDENTITY')
  return [
    ['订单编号', plan.orderId],
    ['卖方 DID', plan.seller],
    ['卖方收款地址', address(p.sellerAccount)],
    ['秘密承诺', p.secretHash],
    ['锁款条件', '仅使用本次备款的第 0 号输出，锁款只在核验后的下一块有效。'],
    ['可领取区块', '锁款入块后第 6 至 36 块'],
    ['最早退款区块', '锁款入块后第 37 块'],
    ...authorityRows(p, refund),
  ]
}

// Keep only a sealed, single-use daily key in this popup while waiting for a block.
// Neither the wrapping key nor the ciphertext is sent to the worker or written to disk.
export async function sealDaily(seed: Uint8Array) {
  requireOk(seed.buffer instanceof ArrayBuffer)
  const data = new Uint8Array(seed.buffer, seed.byteOffset, seed.byteLength)
  try {
    const key = await crypto.subtle.generateKey({ name:'AES-GCM', length:256 }, false, ['encrypt','decrypt'])
    const algorithm = { name:'AES-GCM', iv:crypto.getRandomValues(new Uint8Array(12)) }
    const body = new Uint8Array(await crypto.subtle.encrypt(algorithm, key, data))
    return {
      clear: () => body.fill(0),
      async open() {
        const raw = crypto.subtle.decrypt(algorithm, key, body)
        body.fill(0)
        return new Uint8Array(await raw)
      },
    }
  } finally {
    data.fill(0)
  }
}
