import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { paymentPending, money } from '../api'
import { walletBalance, hasAccountInput, combinedEnabled } from '../portfolio'
import { planSpend, signSpend } from '../spend'
import { pack, unpack } from '../vault'
import { type Bundle } from '../unified'
import { type Snapshot, type Row, requireOk, Failure } from './check'
import { sameBranch, type Context } from './state'
import type { Quote } from '../core'
import { fundingId, outpoint, priorFunding } from '../fundingJournal'

const hash = (s: string) => bytesToHex(sha256(new TextEncoder().encode(s)))
export async function reviewFunding(c: Context, b: Bundle, s: Snapshot) {
  requireOk(combinedEnabled(), 'NETWORK')
  const p = c.request.params
  requireOk(
    c.request.action === 'fundOrder' && 'amount' in p && s.status === 'active' && s.did,
    'IDENTITY',
  )
  const from = b.ordinary.address
  const id = fundingId(from, s.address, s.did, p.termsHash)
  const funds = await walletBalance(from, s.account, id)
  sameBranch(funds, s)
  requireOk(funds.account === s.address && !(await paymentPending(funds)), 'WAITING')
  const prior = await priorFunding(id)
  requireOk(!prior || !funds.history.some((e) => e.txid === prior.txid), 'REPLAY')
  // An unrelated deposit must not change the inputs selected for a retry.
  const byPoint = new Map(funds.utxos.map((c) => [outpoint(c), c]))
  const inputs = prior
    ? prior.inputs.map((key) => {
        const coin = byPoint.get(key)
        requireOk(coin, 'WAITING')
        return coin
      })
    : funds.utxos
  let quote: Quote
  try {
    quote = planSpend(
      from,
      s.account,
      inputs,
      s.address,
      p.amount,
      funds.feePerKb,
      funds.dust,
      p.termsHash,
    )
  } catch {
    throw new Failure('BALANCE')
  }
  const digest = hash(JSON.stringify([c.origin, s.did, p.termsHash, quote]))
  requireOk(!prior || prior.to === digest, 'WAITING')
  const coins = (v: number) => money(v) + ' 测试币'
  const daily = hasAccountInput(quote, from, s.account)
  const rows: Row[] = [
    [
      '使用资金',
      daily
        ? quote.inputs.some((i) => i.script !== quote.inputs[0].script)
          ? '普通收款和协议账户'
          : '协议账户'
        : '普通收款',
    ],
    ['备款至本人的协议账户', s.address],
    ['备款金额（含锁款和结算费用）', coins(quote.amount)],
    ['本次备款手续费', coins(quote.fee)],
    ['本单合计占用', coins(quote.amount + quote.fee)],
    ['找零回本钱包', coins(quote.change)],
    ['订单摘要', p.termsHash],
  ]
  if (prior) rows.push(['仅重送原备款交易', prior.txid])
  // Changing from a first signature to a retry must also invalidate a stale preview.
  return {
    quote,
    digest: prior ? hash(JSON.stringify([digest, prior.txid])) : digest,
    rows,
    prior,
    id,
    daily,
  }
}
// Never sign a second variant of a previously authorized order. If the page
// disappeared before submission, the exact same signed bytes can be retried.
export async function authorizeFunding(
  f: Awaited<ReturnType<typeof reviewFunding>>,
  ordinary: Uint8Array,
  daily: Uint8Array | undefined,
  verify: () => void,
) {
  verify()
  const active = await priorFunding(f.id)
  requireOk(active?.txid === f.prior?.txid, 'WAITING')
  verify()
  if (f.prior) return unpack(ordinary, f.prior)
  const tx = signSpend(ordinary, daily, f.quote)
  const entry = await pack(
    ordinary,
    {
      txid: tx.txid,
      to: f.digest,
      amount: f.quote.amount,
      fee: f.quote.fee,
      time: Math.floor(Date.now() / 1000),
    },
    tx.raw,
  )
  verify()
  await chrome.storage.local.set({ [f.id]: { ...entry, inputs: f.quote.inputs.map(outpoint) } })
  return tx
}
