// 资金、脚本重建和四项权限核验需独立专家审查。
import {
  bytesToHex as hex,
  hexToBytes as decode,
  concatBytes as join,
} from '@noble/hashes/utils.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { money as coins } from '../api'
import { encodeDigest } from '../core'
import { ACCOUNT_PROGRAM } from './rc2'

export const origins = ['http://127.0.0.1:4178', 'http://127.0.0.1:4179']
export const actions = [
  'connect',
  'signMessage',
  'fundOrder',
  'signFunding',
  'signLock',
  'signRefund',
] as const
export const errors = {
  INVALID: '请求格式不正确或含未知字段',
  ORIGIN: '未允许该网页来源',
  DENIED: '已拒绝或撤销连接',
  BUSY: '钱包正在处理另一请求',
  EXPIRED: '请求已过期，请先核对原交易',
  REPLAY: '该来源已用过此请求编号',
  NETWORK: '网络、区块或分支已变化，请重新连接',
  IDENTITY: '账户或身份已变化，请重新连接',
  UNAVAILABLE: '暂时无法核实，请先查原交易',
  MISMATCH: '交易、权限或链上记录不符，已停止',
  BALANCE: '可用余额不足，或无法按本单手续费完成备款。请核对钱包余额和预留资金。',
  WAITING: '先前付款尚未核清，请打开钱包查看交易状态，勿重复支付。',
  EARLY: '尚未到退款高度',
}
export type Code = keyof typeof errors
export class Failure extends Error {
  constructor(public code: Code) {
    super(errors[code])
  }
}
export function problem(e: unknown): Code {
  return e instanceof Failure ? e.code : 'UNAVAILABLE'
}
export function requireOk(ok: unknown, code: Code = 'MISMATCH'): asserts ok {
  if (!ok) throw new Failure(code)
}
type Action = (typeof actions)[number]
export type Account = { keys: string[]; delay: number }
export type Keys = { account: Account; publicKey: string; refundPublicKey: string }
export type Snapshot = Keys & {
  network: 'xctest2'
  did: string | null
  address: string
  height: number
  tip: string
  status: 'unregistered' | 'active' | 'pending' | 'conflict' | 'recovering'
}
type Payment = {
  block: number
  claimant: string
  refundKey: string
  refundAccount: Account
  sellerAccount: Account
  amount: number
  fee: number
  secretHash: string
  wait: 6
  margin: 36
}
type Prev = { amount: number; script: string }
type Tx = { raw: string; prevout: Prev }
export type RequestV1 = {
  v: 1
  id: string
  network: 'xctest2'
  action: Action
  params:
    | { registration?: Tx }
    | { purpose: string; digest: string }
    | { amount: number; termsHash: string }
    | (Tx & { termsHash?: string; payment?: Payment })
}
export type Row = [string, string]
export function shape(obj: unknown, keys: string) {
  requireOk(
    !!obj &&
      typeof obj === 'object' &&
      !Array.isArray(obj) &&
      Object.getPrototypeOf(obj) === Object.prototype &&
      JSON.stringify(Object.keys(obj).sort()) ===
        JSON.stringify(keys ? keys.split(' ').sort() : []),
    'INVALID',
  )
}
const maxMoney = 2100000000000000
function natural(n: number, max = maxMoney, min = 1) {
  return Number.isSafeInteger(n) && n >= min && n <= max
}
export function isHex(s: unknown, n: number) {
  return typeof s === 'string' && s.length === 2 * n && /^[0-9a-f]+$/.test(s)
}
function fingerprint(s: string) {
  return isHex(s, 32) && s !== '0'.repeat(64)
}
function account(a: Account) {
  shape(a, 'keys delay')
  requireOk(
    Array.isArray(a.keys) &&
      a.keys.length === 3 &&
      a.keys.every(fingerprint) &&
      new Set(a.keys).size === 3 &&
      natural(a.delay, 5040, 720),
    'INVALID',
  )
}
function payment(p: Payment) {
  shape(p, 'block claimant refundKey refundAccount sellerAccount amount fee secretHash wait margin')
  account(p.refundAccount)
  account(p.sellerAccount)
  requireOk(
    p.wait === 6 &&
      p.margin === 36 &&
      natural(p.block, 499999963) &&
      natural(p.amount) &&
      natural(p.fee) &&
      natural(p.amount + p.fee) &&
      [p.claimant, p.refundKey, p.secretHash].every(fingerprint),
    'INVALID',
  )
  const ids = [...p.refundAccount.keys, ...p.sellerAccount.keys]
  requireOk(
    p.claimant !== p.refundKey &&
      !ids.includes(p.claimant) &&
      !ids.includes(p.refundKey) &&
      !sameAccount(p.refundAccount, p.sellerAccount),
  )
}
function tx(t: Tx) {
  shape(t.prevout, 'amount script')
  requireOk(
    typeof t.raw === 'string' &&
      t.raw.length <= 2048 &&
      isHex(t.raw, t.raw.length / 2) &&
      t.raw.length % 2 === 0 &&
      natural(t.prevout.amount) &&
      (isHex(t.prevout.script, 35) || isHex(t.prevout.script, 37)),
    'INVALID',
  )
}
export function validateRequest(req: RequestV1) {
  shape(req, 'v id network action params')
  requireOk(req.v === 1 && isHex(req.id, 16) && actions.includes(req.action), 'INVALID')
  requireOk(req.network === 'xctest2', 'NETWORK')
  const p = req.params
  if (req.action === 'connect') {
    if (p && Object.hasOwn(p, 'registration')) {
      shape(p, 'registration')
      const t = (p as { registration: Tx }).registration
      shape(t, 'raw prevout')
      tx(t)
    } else shape(p, '')
  } else if (req.action === 'fundOrder') {
    shape(p, 'amount termsHash')
    requireOk(
      'amount' in p && natural(p.amount, maxMoney - 50000, 100001) && fingerprint(p.termsHash),
      'INVALID',
    )
  } else if (req.action === 'signMessage') {
    shape(p, 'purpose digest')
    requireOk(
      'purpose' in p &&
        typeof p.purpose === 'string' &&
        /^[a-z][a-z0-9.-]{0,63}$/.test(p.purpose) &&
        isHex(p.digest, 32),
      'INVALID',
    )
  } else {
    shape(
      p,
      'raw prevout' +
        (req.action === 'signRefund' ? '' : ' termsHash') +
        (req.action === 'signFunding' ? '' : ' payment'),
    )
    const t = p as Tx & { termsHash: string; payment: Payment }
    tx(t)
    if (req.action !== 'signRefund') requireOk(isHex(t.termsHash, 32), 'INVALID')
    if (req.action !== 'signFunding') payment(t.payment)
  }
}
export function sameAccount(a: Account, b: Account) {
  return a.delay === b.delay && a.keys.join() === b.keys.join()
}
export function fromSender(sender: chrome.runtime.MessageSender) {
  const origin = sender.origin
  requireOk(
    !sender.id &&
      sender.frameId === 0 &&
      typeof sender.tab?.id === 'number' &&
      !!sender.url &&
      !!origin &&
      origins.includes(origin) &&
      new URL(sender.url).origin === origin &&
      sender.url.startsWith(origin + '/') &&
      (!sender.documentLifecycle || sender.documentLifecycle === 'active'),
    'ORIGIN',
  )
  return origin
}
const b = (...ns: number[]) => Uint8Array.of(...ns)
const H = (a: Uint8Array) => sha256(sha256(a))
const u32 = (n: number) => b(n, n >>> 8, n >>> 16, n >>> 24)
const u64 = (n: number) => join(u32(n), u32(Math.floor(n / 4294967296)))
const blob = (data: Uint8Array) =>
  join(data.length < 253 ? b(data.length) : b(0xfd, data.length, data.length >>> 8), data)
const scriptHash = (raw: Uint8Array) => 'aa20' + hex(H(raw)) + '87'
const scriptAddress = (raw: Uint8Array) => encodeDigest(H(raw), 11)
export const address = (a: Account) => scriptAddress(program(a))
export const pqAddress = (key: string) => encodeDigest(decode(key), 35)
export const keyHash = (pub: string) => hex(sha256(decode(pub)))
export function program(a: Account, identity = false) {
  account(a)
  return decode(
    a.keys.map((k) => '20' + k).join('') +
      '02' +
      hex(b(a.delay, a.delay >>> 8)) +
      (identity ? '00' : '51') +
      ACCOUNT_PROGRAM,
  )
}
function operand(n: number) {
  if (n <= 16) return hex(b(n === 0 ? 0 : 0x50 + n))
  let data = hex(u64(n)).replace(/(00)+$/, '')
  if (parseInt(data.slice(-2), 16) >= 128) data += '00'
  return hex(b(data.length / 2)) + data
}
function authority(key: string) {
  return '780274097f7701418876a820' + key + '88be'
}
function exact(amount: number, a: Account) {
  return '00d1008800cc' + operand(amount) + '8800cd23' + scriptHash(program(a)) + '88'
}
// Single payee RC2 Payment.redeem. No arbitrary script or object supplied by the page is executed.
export function condition(p: Payment) {
  payment(p)
  const deadline = operand(p.block + 36)
  return decode(
    'c3518800c9008800ce008800c6' +
      operand(p.amount + p.fee) +
      '886382012088a820' +
      p.secretHash +
      '88c2040100435888bf769269' +
      deadline +
      'a16956b275' +
      authority(p.claimant) +
      'c45288' +
      exact(p.amount, p.sellerAccount) +
      '51d1008851cc0088096a495843414901220000c87e0200007ec1aa7e51cd8867' +
      deadline +
      'b175' +
      authority(p.refundKey) +
      'c45188' +
      exact(p.amount, p.refundAccount) +
      '6851',
  )
}
function parse(raw: string) {
  const data = decode(raw),
    view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  let i = 0
  const take = (n: number) => {
    requireOk(i + n <= data.length)
    i += n
    return data.slice(i - n, i)
  }
  function num() {
    take(4)
    return view.getUint32(i - 4, true)
  }
  const version = num()
  requireOk(take(1)[0] === 1)
  const hash = take(32),
    vout = num(),
    point = data.slice(5, i)
  requireOk(take(1)[0] === 0)
  const sequence = num(),
    count = take(1)[0],
    start = i
  requireOk(count >= 1 && count <= 3)
  const outputs = Array.from({ length: count }, () => {
    take(8)
    const amount = Number(view.getBigUint64(i - 8, true)),
      len = take(1)[0]
    requireOk(natural(amount, maxMoney, 0) && len > 0 && len < 253)
    return { amount, script: hex(take(len)) }
  })
  const encoded = data.slice(start, i)
  const locktime = num(),
    expiry = version === 0x58430001 ? num() : 0
  requireOk(i === data.length)
  return {
    version,
    vout,
    sequence,
    outputs,
    locktime,
    expiry,
    source: hex(hash.reverse()) + ':' + vout,
    digest: (code: Uint8Array, value: number) =>
      hex(
        H(
          join(
            u32(version),
            H(point),
            H(u32(sequence)),
            point,
            blob(code),
            u64(value),
            u32(sequence),
            H(encoded),
            data.slice(i - (version === 2 ? 4 : 8)),
            u32(0x41),
          ),
        ),
      ),
  }
}
const money = (n: number) => coins(n) + ' 测试币'
export function inspect(req: RequestV1, keys: Keys, height: number, origin: string) {
  validateRequest(req)
  requireOk(req.action !== 'fundOrder', 'INVALID')
  requireOk(origins.includes(origin), 'ORIGIN')
  const a = keys.account,
    rows: Row[] = []
  account(a)
  const refund = keyHash(keys.refundPublicKey)
  requireOk(keyHash(keys.publicKey) === a.keys[0] && !a.keys.includes(refund), 'IDENTITY')
  if (req.action === 'signMessage') {
    const { purpose, digest } = req.params as { purpose: string; digest: string }
    const data = join(
      new TextEncoder().encode('xchain-web/1\0' + origin + '\0' + purpose + '\0'),
      decode(digest),
    )
    const signed = hex(sha256(data))
    rows.push(
      ['业务用途', purpose],
      ['网页提供的业务摘要', digest],
      ['含来源与用途的消息摘要', signed],
    )
    return { digest: signed, rows }
  }
  const t = ('registration' in req.params ? req.params.registration : req.params) as Tx & {
    termsHash?: string
    payment?: Payment
  }
  const { prevout: prev } = t
  const tx = parse(t.raw),
    out = tx.outputs,
    first = out[0]
  const own = '76a820' + a.keys[0] + '88bd',
    fee = prev.amount - out.reduce((v, o) => v + o.amount, 0)
  requireOk(natural(fee) && fee === 50000)
  const lock = req.action === 'signLock',
    ret = req.action === 'signRefund'
  requireOk(tx.sequence === 0xfffffffe || (!lock && !ret && tx.sequence === 0xffffffff))
  requireOk(tx.version === (lock ? 0x58430001 : 2))
  if (!lock) requireOk(tx.expiry === 0)
  if (!lock && !ret) requireOk(tx.locktime === 0 && prev.script === own)
  const last = out[out.length - 1]
  rows.push(
    ['原输入', tx.source],
    ['原输入金额', money(prev.amount)],
    ['原输出脚本', prev.script],
    ['本笔手续费', money(fee)],
    ['交易到期高度', tx.expiry ? '第 ' + tx.expiry + ' 块' : '没有到期高度'],
  )
  let code: Uint8Array = decode(prev.script)
  if (req.action === 'connect') {
    const cred = program(a, true)
    requireOk(
      out.length === 2 &&
        first.amount === 100000 &&
        first.script === scriptHash(cred) &&
        last.amount === 0 &&
        last.script === '6a485843414901010001' + a.keys[0] + hex(H(cred)),
    )
    rows.push(
      ['身份凭证', money(first.amount)],
      ['凭证地址', scriptAddress(cred)],
      ['账户地址', address(a)],
      ['账户找回安全期', a.delay + ' 块，仅在发起找回时生效。'],
    )
  } else if (req.action === 'signFunding') {
    requireOk(
      (out.length === 2 || out.length === 3) &&
        first.amount > 0 &&
        first.script === scriptHash(program(a)) &&
        last.amount === 0 &&
        last.script === '6a285843414901200000' + t.termsHash,
    )
    rows.push(['备款至本账户', address(a)], ['备款金额', money(first.amount)])
    if (out.length === 3) {
      requireOk(out[1].script === own && out[1].amount > 0)
      rows.push(['退回普通地址', pqAddress(a.keys[0])], ['找零', money(out[1].amount)])
    }
  } else {
    const p = t.payment!,
      buyer = p.refundAccount
    const redeem = condition(p),
      deadline = p.block + 36
    requireOk(p.fee === 50000)
    requireOk(
      !a.keys.includes(p.claimant) &&
        !a.keys.includes(p.refundKey) &&
        (!ret || p.refundKey === refund),
    )
    requireOk(tx.vout === 0)
    if (lock) {
      code = program(a)
      requireOk(
        sameAccount(a, buyer) &&
          prev.script === scriptHash(code) &&
          out.length === 2 &&
          first.amount === p.amount + p.fee &&
          first.script === scriptHash(redeem) &&
          last.amount === 0 &&
          last.script === '6a2b58434149012100' + hex(u32(p.block)) + hex(H(redeem)),
      )
      requireOk(tx.locktime === p.block - 1 && tx.expiry === p.block)
      requireOk(p.block === height + 1, 'NETWORK')
      if (p.refundKey !== refund)
        rows.push([
          '注意 · 第三方退款权限',
          '仅下列外部退款钥匙能申请退款。本机无法代签，第三方拒绝或丢失钥匙可能导致本金无法退回。退款去向仍为买家原账户。',
        ])
      rows.push(
        ['锁款地址', scriptAddress(redeem)],
        ['实际锁款', money(first.amount)],
        ['其中预留结算费', money(p.fee)],
      )
    } else {
      code = redeem
      requireOk(
        prev.script === scriptHash(code) &&
          prev.amount === p.amount + p.fee &&
          tx.locktime === deadline &&
          out.length === 1 &&
          first.amount === p.amount &&
          first.script === scriptHash(program(buyer)) &&
          fee === p.fee,
      )
      requireOk(height + 1 > deadline, 'EARLY')
    }
    rows.push(
      ['本金', money(p.amount)],
      ['卖方收款地址', address(p.sellerAccount)],
      ['秘密承诺', p.secretHash],
      ['可领取区块', '第 ' + (p.block + 6) + ' 至 ' + deadline + ' 块'],
      ['最早退款区块', '第 ' + (deadline + 1) + ' 块'],
      ['① 领取方 · 公钥哈希', p.claimant],
      [p.refundKey === refund ? '② 退款方 · 本机独立钥匙' : '② 退款方 · 外部独立钥匙', p.refundKey],
      ['③ 本金退回原账户', address(buyer)],
      ['④ 到账后可直接支出 · 日常钥匙', buyer.keys[0]],
      ['备用钥匙', buyer.keys[1]],
      ['恢复钥匙', buyer.keys[2]],
      [
        '原账户权限',
        '日常钥匙可单独支出，无金额、收款人限制。日常钥匙加备用钥匙或恢复钥匙可换钥。备用钥匙和恢复钥匙联合申请，等待 ' +
          buyer.delay +
          ' 块后可完成恢复，期间可用日常钥匙取消。换钥不自动迁移旧退款。',
      ],
    )
  }
  if (t.termsHash) rows.push(['成交条款摘要', t.termsHash])
  const digest = tx.digest(code, prev.amount)
  rows.push(['交易签字摘要', digest])
  return { rows, digest }
}
