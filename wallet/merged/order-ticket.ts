// Local-only attachment. Never include these fields in the signed request or in a gateway call.
import { isHex, requireOk, shape, type RequestV1 } from './protocol/check'
import type { DraftRecord } from './api'

export const schema = 'xctest2/purchase/1'
export const purchaseKey = (txid: string) => 'purchase.lock.' + txid
export type Recovery = {
  context: string; termsHash: string; factor: string; secretHash: string; keyHash: string
  iv: string; digest: string; ext: string; size: number
}
const fingerprint = (v: unknown) => typeof v === 'string' && /^(sha256|dataset-v1|link-v1|stream-v1):[a-f0-9]{64}$/.test(v)

export function checkRecovery(req: RequestV1, r: Recovery, buyer?: string) {
  requireOk(req.action === 'signLock' && 'payment' in req.params && 'termsHash' in req.params, 'INVALID')
  const { payment, termsHash } = req.params
  requireOk(payment && termsHash, 'INVALID')
  checkRecoveryTerms(termsHash, payment, r, buyer)
}

export function checkRecoveryTerms(termsHash: string, payment: { amount:number; fee:number; secretHash:string },
  r: Recovery, buyer?: string) {
  shape(r, 'context termsHash factor secretHash keyHash iv digest ext size')
  requireOk(r.termsHash === termsHash && r.secretHash === payment.secretHash &&
    [r.factor,r.keyHash,r.digest].every(x => isHex(x,32)) && isHex(r.iv,12) &&
    typeof r.ext === 'string' && /^[a-z0-9]{1,8}$/.test(r.ext) &&
    Number.isSafeInteger(r.size) && r.size > 16 && r.size <= 2 ** 31 + 8192 &&
    typeof r.context === 'string' && r.context.length <= 1024, 'INVALID')
  let c
  try { c = JSON.parse(r.context) } catch { requireOk(false,'INVALID') }
  requireOk(Array.isArray(c) && JSON.stringify(c) === r.context && c[0] === 'ds-delivery-rc2' &&
    isHex(c[1],16) && c.slice(2,5).every(x => isHex(x,32)) && c[3] !== c[4] &&
    (buyer === undefined || c[3] === buyer) && c[5] === String(payment.amount) && fingerprint(c[6]) &&
    ['use','train','resell'].includes(c[7]) && ['bundle','perUse'].includes(c[8]) &&
    c[9] === String(payment.fee) && c[10] === c[9] && c[11] === '0' && c[12] === c[5] &&
    c[13] === 'hkdf-zk-v1' && (c.length === 14 || (c.length === 17 && c[14] === 'result' &&
      (c[15] === null || fingerprint(c[15])) && fingerprint(c[16]))), 'INVALID')
  return { orderId: c[1] as string, seller: c[4] as string }
}

// Reject unbounded and cross-purpose inputs before unlocking the wallet or looking up any transaction.
export async function readPurchase(file: File): Promise<{ record: DraftRecord; cipher?: Blob }> {
  const header = new DataView(await file.slice(0,8).arrayBuffer())
  requireOk(header.byteLength === 8 && file.size <= 2 ** 31 + 24584, 'INVALID')
  const packed = header.getUint32(0) === 0x58435031 // XCP1
  const size = packed ? header.getUint32(4) : file.size
  requireOk(size > 0 && size <= 16384 && (!packed || file.size > size + 24),'INVALID')
  const record = JSON.parse(await file.slice(packed ? 8 : 0, packed ? 8 + size : size).text())
  checkRecord(record)
  return {record, cipher: packed ? file.slice(8 + size) : undefined}
}

export function checkRecord(record: DraftRecord) {
  shape(record,'txid to amount fee time sealed')
  shape(record.sealed,'iv ciphertext')
  requireOk(record.to === schema && isHex(record.txid,32) && record.txid !== '0'.repeat(64) &&
    record.amount === 0 && record.fee === 0 && Number.isSafeInteger(record.time) &&
    typeof record.sealed.iv === 'string' && record.sealed.iv.length === 16 &&
    typeof record.sealed.ciphertext === 'string' && record.sealed.ciphertext.length <= 15000,'INVALID')
}
