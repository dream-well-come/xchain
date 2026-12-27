/** Wallet-only planner. The web bridge supplies an order digest and amount,
 * never arbitrary output scripts, inputs, change or signing payloads. */
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex as hex, hexToBytes as decode } from '@noble/hashes/utils.js'
import {
  assemble,
  INPUT_BYTES,
  lockingScript,
  MAX_BYTES,
  output,
  positive,
  verifiedPool,
  withKey,
  type Coin,
  type Quote,
} from './core'
import { address, isHex, program, type Account } from './protocol/check'

const FUNDING_FEE = 50_000
const feeFor = (size: number, rate: number) => Math.ceil((size * rate) / 1000)
const protocolInput = (redeem: Uint8Array) => INPUT_BYTES + 1 + 3 + redeem.length
const protocolScript = (redeem: Uint8Array) => 'aa20' + hex(sha256(sha256(redeem))) + '87'
const ordinaryScript = (pub: Uint8Array) => '76a820' + hex(sha256(pub)) + '88bd'

export function walletScripts(from: string, account: Account) {
  const ordinary = hex(lockingScript(from))
  if (account.keys.includes(ordinary.slice(6, -4))) throw Error('普通收款与协议钥匙必须独立。')
  return { ordinary, protocol: protocolScript(program(account)) }
}

type Plan = {
  ordinary: string
  protocol: string
  daily: string
  redeem: Uint8Array
  outputs: Uint8Array[]
  size: number
}
const plans = new WeakMap<Quote, Plan>()

export function planSpend(
  from: string,
  account: Account,
  coins: Coin[],
  to: string,
  amount: number,
  feePerKb: number,
  dust: number,
  termsHash?: string,
): Quote {
  const { ordinary, protocol } = walletScripts(from, account)
  const redeem = program(account)
  const funding = termsHash !== undefined
  if (funding && (!isHex(termsHash, 32) || to !== address(account)))
    throw Error('备款账户或订单摘要不匹配。')
  const destination = funding ? decode(protocol) : lockingScript(to)
  const self = !funding && hex(destination) === ordinary
  const pool = verifiedPool(self ? [protocol] : [ordinary, protocol], coins, amount, feePerKb, dust)
  const first = output(amount, destination)
  const note = funding ? output(0, decode('6a285843414901200000' + termsHash)) : undefined
  const inputs: Coin[] = []
  let base = 10 + first.length + (note?.length ?? 0)
  // A large script input can cost more than the whole fixed funding fee at
  // peak relay rates. Look for a single affordable coin before combining.
  if (funding) {
    const target = amount + FUNDING_FEE
    const fits = (c: Coin) => {
      const change = c.amount - target
      if (change !== 0 && change < dust) return false
      const bytes =
        base +
        (c.script === ordinary ? INPUT_BYTES : protocolInput(redeem)) +
        (change ? 9 + c.script.length / 2 : 0)
      return feeFor(bytes, feePerKb) <= FUNDING_FEE
    }
    const single = pool.find((c) => c.amount === target && fits(c)) ?? pool.find(fits)
    if (single) pool.splice(0, pool.length, single)
  }
  let total = 0
  for (const c of pool) {
    inputs.push(c)
    total += c.amount
    if (!positive(total)) throw Error('输入总额超出网络限制。')
    base += c.script === ordinary ? INPUT_BYTES : protocolInput(redeem)
    if (base > MAX_BYTES) throw Error('单笔输入过多，请分批转账。')
    const withChange = base + 9 + c.script.length / 2
    const remaining = total - amount
    let change = 0
    if (funding) {
      if (remaining < FUNDING_FEE) continue
      change = remaining - FUNDING_FEE
      if (change > 0 && change < dust) continue
      if (feeFor(change ? withChange : base, feePerKb) > FUNDING_FEE)
        throw Error('当前输入笔数或网络费率超过订单备款手续费上限。')
    } else {
      if (remaining < feeFor(base, feePerKb)) continue
      const afterFee = remaining - feeFor(withChange, feePerKb)
      if (afterFee >= dust) change = afterFee
    }
    const size = change ? withChange : base
    if (size > MAX_BYTES) throw Error('单笔输入过多，请分批转账。')
    const outputs = [first]
    if (change) outputs.push(output(change, decode(c.script)))
    if (note) outputs.push(note)
    Object.freeze(inputs)
    const q = Object.freeze({
      inputs,
      to: to.toLowerCase(),
      amount,
      fee: remaining - change,
      change,
    })
    plans.set(q, { ordinary, protocol, daily: account.keys[0], redeem, outputs, size })
    return q
  }
  throw Error('可用余额不足以支付金额、手续费或最小找零。')
}

// Consuming the entire reserved outpoint invalidates any subsequent lock
// attempt and leaves no residual reservation. No credential input is accepted.
export function planRelease(
  from: string,
  account: Account,
  coin: Coin,
  feePerKb: number,
  dust: number,
): Quote {
  const fee = feeFor(10 + protocolInput(program(account)) + 46, feePerKb)
  return planSpend(from, account, [coin], from, coin.amount - fee, feePerKb, dust)
}

export function signSpend(ordinarySeed: Uint8Array, dailySeed: Uint8Array | undefined, q: Quote) {
  const p = plans.get(q)
  if (!p) throw Error('报价已失效，请重新核对。')
  const signed = withKey(ordinarySeed, (pub, secret) => {
    if (ordinaryScript(pub) !== p.ordinary) throw Error('签名钱包与普通地址不符。')
    const ordinary = { pub, secret }
    if (!q.inputs.some((c) => c.script === p.protocol))
      return assemble(q, p.outputs, p.size, () => ordinary)
    if (!dailySeed) throw Error('请先确认使用协议账户余额。')
    return withKey(dailySeed, (daily, key) => {
      if (hex(sha256(daily)) !== p.daily) throw Error('日常钥匙与协议账户不符。')
      return assemble(q, p.outputs, p.size, (c) =>
        c.script === p.ordinary ? ordinary : { pub: daily, secret: key, redeem: p.redeem },
      )
    })
  })
  plans.delete(q)
  return signed
}
