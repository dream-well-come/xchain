import type { Coin } from './core'

import { validNetwork } from './network'
export type Entry = {
  superseded?: boolean
  kind?: 'funding' | 'release'
  principal?: number
  to?: string | null
  txid: string
  delta: number
  fee: number | null
  height: number | null
  confirmations: number
  state: 'pending' | 'confirmed' | 'detached' | 'unknown'
  time: number | null
}
export type Snapshot = {
  network: string
  genesis: string
  checkpoint: string | null
  lab?: boolean
  teamAnchor?: string | null
  height: number
  tip: string
  feePerKb: number
  dust: number
  address: string
  available: number
  immature: number
  pending: number
  utxos: Coin[]
  history: Entry[]
}
export type DraftRecord = {
  sealed: { iv: string; ciphertext: string }
  to: string
  txid: string
  amount: number
  fee: number
  time: number
}
const hex = (s: string) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
const units = (n: number) => Number.isSafeInteger(n) && n >= 0
export class Rejected extends Error {}
async function request<T>(path: string, raw?: string): Promise<T> {
  const reading = raw === undefined
  const send = () =>
    fetch(__API__ + '/v1/' + path, {
      method: reading ? 'GET' : 'POST',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      headers: reading ? undefined : { 'Content-Type': 'application/json' },
      body: reading ? undefined : JSON.stringify({ raw }),
      signal: AbortSignal.timeout(15000),
    })
  let r: Response
  try {
    r = await send()
    if (reading && r.status === 503) {
      await r.body?.cancel().catch(() => {})
      await new Promise((resolve) => setTimeout(resolve, 700))
      r = await send()
    }
  } catch {
    throw Error(__LAB__ ? '无法连接，请确认本地测试服务已启动' : '无法连接钱包服务，请检查网络')
  }
  if (r.status === 401 || r.status === 403) throw new Rejected('钱包服务暂时拒绝连接，请联系管理员')
  const data = await r.json().catch(() => null)
  if (!r.ok) {
    const reason =
      typeof data?.detail === 'string' && data.detail.length <= 100
        ? data.detail
        : '服务暂时不可用，请稍后刷新'
    if ([400, 409, 413, 415, 422, 429].includes(r.status)) throw new Rejected(reason)
    throw Error(reason)
  }
  if (!data) throw Error('服务响应不完整')
  return data
}
export async function balance(address: string, combined?: { account: string; daily: string }) {
  if (combined && !__API__.startsWith('http://127.0.0.1:'))
    throw Error('合并余额只支持本机钱包服务')
  const query = combined ? '?' + new URLSearchParams(combined) : ''
  const s = await request<Snapshot>('wallet/' + encodeURIComponent(address) + query)
  if (s.address !== address || !validNetwork(s, __API__))
    throw Error('网络或区块校验失败，已暂停转账')
  if (
    ![s.available, s.pending, s.immature, s.feePerKb, s.dust].every(units) ||
    !Array.isArray(s.utxos) ||
    !s.utxos.every(
      (c) => units(c.amount) && hex(c.txid) && units(c.vout) && typeof c.script === 'string',
    ) ||
    s.utxos.reduce((n, c) => n + c.amount, 0) !== s.available ||
    !Array.isArray(s.history) ||
    !s.history.every(
      (e) =>
        hex(e.txid) &&
        (e.superseded === undefined || typeof e.superseded === 'boolean') &&
        (e.kind === undefined ||
          (['funding', 'release'].includes(e.kind) && units(e.principal!))) &&
        (e.to == null || typeof e.to === 'string') &&
        Number.isSafeInteger(e.delta) &&
        (e.fee === null || units(e.fee)) &&
        (e.time === null || units(e.time)) &&
        (e.height === null || units(e.height)) &&
        units(e.confirmations) &&
        ['confirmed', 'pending', 'detached', 'unknown'].includes(e.state),
    )
  )
    throw Error('账目未能核对，请重新刷新')
  return s
}
export async function transmit(
  method: 'preflight' | 'broadcast',
  tx: { txid: string; raw: string },
) {
  const v = await request<{ txid: string }>(method, tx.raw)
  if (v.txid !== tx.txid) throw Error('交易编号不一致，请先核查原交易')
}
export const journal = async (): Promise<DraftRecord | undefined> =>
  (await chrome.storage.local.get('sending')).sending
function completed(e: Entry) {
  return (
    (e.state === 'confirmed' && units(e.confirmations) && e.confirmations > 0) ||
    ((e.state === 'detached' || e.state === 'unknown') && e.superseded === true)
  )
}

export function blocksSpending(e: Entry) {
  return e.delta < 0 && !completed(e)
}

function resolvedJournal(s: Snapshot, j: DraftRecord) {
  const matches = s.history.filter((e) => e.txid === j.txid)
  return matches.length === 1 && completed(matches[0])
}

// Funding confirmation already owns xchain-payment. Consult the same verified
// snapshot without taking that lock a second time or modifying the journal.
export async function paymentPending(s: Snapshot) {
  const j = await journal()
  return s.history.some(blocksSpending) || (!!j && !resolvedJournal(s, j))
}

export async function reconcile(s: Snapshot) {
  const j = await journal()
  const outgoing = s.history.some(blocksSpending)
  if (!j) return outgoing
  if (resolvedJournal(s, j)) {
    return navigator.locks.request('xchain-payment', async () => {
      const current = await journal()
      if (current && current.txid !== j.txid) return true
      if (current) await chrome.storage.local.remove('sending')
      return outgoing
    })
  }
  const e = s.history.find((e) => e.txid === j.txid)
  if (!e) {
    let state: Entry['state'] = 'unknown'
    try {
      const result = await request<Entry>('tx/' + j.txid)
      if (result.txid === j.txid && ['pending', 'detached'].includes(result.state))
        state = result.state
    } catch {
      /* treat missing acknowledgements as unresolved */
    }
    s.history.unshift({
      txid: j.txid,
      to: j.to,
      state,
      time: j.time,
      delta: -(j.amount + j.fee),
      fee: j.fee,
      height: null,
      confirmations: 0,
    })
  }
  return true
}
export function toUnits(s: string) {
  if (!/^(0|[1-9]\d{0,7})(\.\d{1,8})?$/.test(s.trim())) throw Error('请输入正数，最多保留 8 位小数')
  const [whole, part = ''] = s.trim().split('.')
  const n = Number(whole + part.padEnd(8, '0'))
  if (!units(n) || !n || n > 21000000e8) throw Error('请核对转账金额')
  return n
}
export function money(n: number) {
  const v = String(Math.abs(n)).padStart(9, '0')
  const part = v.slice(-8).replace(/0+$/, '')
  return (
    (n < 0 ? '−' : '') +
    v.slice(0, -8).replace(/\B(?=(\d{3})+(?!\d))/g, ',') +
    (part ? '.' + part : '')
  )
}
