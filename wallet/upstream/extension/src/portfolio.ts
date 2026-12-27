// Use an atomic server view, then independently check every spendable outpoint.
import { applyFundingHolds } from './fundingJournal'
import { isolatedApi, followerApi } from './network'
import { balance, type Snapshot } from './api'
import { address, isHex, type Account } from './protocol/check'
import type { Coin, Quote } from './core'
import { walletScripts, planRelease, planSpend } from './spend'

export type Portfolio = Snapshot & {
  submitting?: number
  account: string
  reserved: Coin[]
  locked: number
}
const valid = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 21000000e8
export const combinedEnabled = () => __API__ === isolatedApi || __API__ === followerApi
export async function walletBalance(
  from: string,
  account: Account,
  retryId?: string,
): Promise<Portfolio> {
  const descriptor = { account: address(account), daily: account.keys[0] }
  const combined = combinedEnabled()
  const raw = await balance(from, combined ? descriptor : undefined)
  const view = (
    combined ? raw : { ...raw, account: descriptor.account, reserved: [], locked: 0 }
  ) as Portfolio
  const own = walletScripts(from, account)
  const seen = new Set<string>()
  const invalid = () => Error('钱包资金未能核对，请刷新后重试')
  if (view.account !== descriptor.account || !Array.isArray(view.reserved) || !valid(view.locked))
    throw invalid()
  function verify(c: Coin, reserved: boolean) {
    if (
      !c ||
      !isHex(c.txid, 32) ||
      !Number.isSafeInteger(c.vout) ||
      c.vout < 0 ||
      c.vout > 0xffffffff ||
      !valid(c.amount) ||
      c.amount === 0 ||
      (!combined && c.script !== own.ordinary) ||
      (c.script !== own.protocol && (reserved || c.script !== own.ordinary)) ||
      (reserved && c.vout !== 0) ||
      'token' in c ||
      'tokenData' in c
    )
      throw invalid()
    const id = c.txid + ':' + c.vout
    if (seen.has(id)) throw invalid()
    seen.add(id)
  }
  view.utxos.forEach((c) => verify(c, false))
  view.reserved.forEach((c) => verify(c, true))
  if (
    !valid(
      view.available +
        view.immature +
        view.pending +
        view.locked +
        view.reserved.reduce((n, c) => n + c.amount, 0),
    )
  )
    throw invalid()
  return combined ? applyFundingHolds(view, retryId) : view
}

export function hasAccountInput(q: Quote, from: string, account: Account) {
  const script = walletScripts(from, account).protocol
  return q.inputs.some((c) => c.script === script)
}

// A release sweeps exactly one reserved coin to this wallet. It cannot touch a locked order.
export function transferQuote(
  view: Portfolio,
  account: Account,
  to: string,
  amount: number,
  releaseId?: string,
) {
  if (releaseId) {
    const coin = view.reserved.find((c) => c.txid === releaseId)
    if (!coin || to !== view.address) throw Error('该笔备款已使用或不再可用，请刷新核对')
    return planRelease(view.address, account, coin, view.feePerKb, view.dust)
  }
  if (view.address === to.toLowerCase()) throw Error('请使用另一个钱包的收款地址')
  return planSpend(view.address, account, view.utxos, to, amount, view.feePerKb, view.dust)
}
