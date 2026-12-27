// One atomic local record binds an interrupted authorization to its inputs.
// Only a confirmed chain outcome may discard the encrypted transaction.
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { DraftRecord } from './api'
import type { Coin } from './core'
import type { Portfolio } from './portfolio'
import { isHex, requireOk } from './protocol/check'

export type FundingDraft = DraftRecord & { inputs: string[] }
const hash = (parts: string[]) =>
  bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(parts))))
const prefix = (ordinary: string, account: string) =>
  'xchain.funding.' + hash([__API__, ordinary, account]) + '.'
export const fundingId = (ordinary: string, account: string, did: string, terms: string) =>
  prefix(ordinary, account) + hash([did, terms])
export const outpoint = (coin: Coin) => coin.txid + ':' + coin.vout

function pending(record: unknown): FundingDraft | undefined {
  requireOk(
    record && typeof record === 'object' && 'txid' in record && isHex(record.txid, 32),
    'WAITING',
  )
  if (Object.keys(record).length === 1) return
  const draft = record as FundingDraft
  requireOk(
    draft.sealed &&
      Array.isArray(draft.inputs) &&
      draft.inputs.length > 0 &&
      draft.inputs.length <= 26 &&
      new Set(draft.inputs).size === draft.inputs.length &&
      draft.inputs.every(
        (id) => typeof id === 'string' && /^[a-f0-9]{64}:(0|[1-9]\d{0,9})$/.test(id),
      ),
    'WAITING',
  )
  return draft
}

export async function priorFunding(id: string): Promise<FundingDraft | undefined> {
  const record = (await chrome.storage.local.get(id))[id]
  if (record === undefined) return
  const draft = pending(record)
  requireOk(draft, 'REPLAY')
  return draft
}

export async function applyFundingHolds(view: Portfolio, retryId?: string): Promise<Portfolio> {
  const own = prefix(view.address, view.account)
  const local = chrome.storage.local
  const keys =
    typeof local.getKeys === 'function' ? await local.getKeys() : Object.keys(await local.get(null))
  const ids = keys.filter((k) => k.startsWith(own))
  view.submitting = 0
  if (!ids.length) return view
  const records = await local.get(ids)
  const history = new Map(view.history.map((e) => [e.txid, e]))
  const held = new Set<string>()
  const closed: Record<string, { txid: string }> = {}
  for (const id of ids) {
    const draft = pending(records[id])
    if (!draft) continue
    const entry = history.get(draft.txid)
    if (
      entry &&
      ((entry.state === 'confirmed' && entry.confirmations > 0) ||
        ((entry.state === 'detached' || entry.state === 'unknown') && entry.superseded === true))
    ) {
      closed[id] = { txid: draft.txid }
      continue
    }
    if (id !== retryId) for (const input of draft.inputs) held.add(input)
  }
  if (Object.keys(closed).length) await local.set(closed)
  // Never count an input twice after the node starts reporting the spend.
  const keep: Coin[] = []
  for (const coin of view.utxos) {
    if (held.has(outpoint(coin))) view.submitting += coin.amount
    else keep.push(coin)
  }
  view.utxos = keep
  view.available -= view.submitting
  return view
}
