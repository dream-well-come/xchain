import type { Coin } from './core'

const genesis = '514f3100cc9c337459762a37d658d8c646fadc1b9aa57a282ab6372f00f24d9e'
const checkpoint = 'eb3ff50ffac03f757d5d0d509c9490b299fe24fa843622f079f78607a1b08224'
// The local lab shares the first 102 blocks with the team chain.
const teamAnchor = '59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6'
export type Entry = {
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
  checkpoint: string
  teamAnchor?: string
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
  const send = () => fetch(__API__ + '/v1/' + path, {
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
export async function balance(address: string) {
  const s = await request<Snapshot>('wallet/' + encodeURIComponent(address))
  if (
    s.address !== address ||
    s.network !== 'xctest2' ||
    s.genesis !== genesis ||
    s.checkpoint !== checkpoint ||
    (!__LAB__ && s.teamAnchor !== teamAnchor) ||
    !units(s.height) ||
    s.height < 102 ||
    !hex(s.tip)
  )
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
export async function reconcile(s: Snapshot) {
  const j = await journal()
  const outgoing = s.history.some((e) => e.delta < 0 && e.state !== 'confirmed')
  if (!j) return outgoing
  const e = s.history.find((e) => e.txid === j.txid)
  if (e?.state === 'confirmed' && e.confirmations > 0) {
    await navigator.locks.request('xchain-payment', async () => {
      if ((await journal())?.txid === j.txid) await chrome.storage.local.remove('sending')
    })
    return outgoing
  }
  if (!e) {
    let state: Entry['state'] = 'unknown'
    try {
      const result = await request<Entry>('tx/' + j.txid)
      if (result.txid === j.txid && ['pending', 'detached'].includes(result.state)) state = result.state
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
    (n < 0 ? '−' : '') + v.slice(0, -8).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (part ? '.' + part : '')
  )
}
