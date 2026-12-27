// Each saved receipt owns just its signed outpoints. A cancelled order or
// failed HTTP response cannot make those bytes unspendable on the chain.
import type { Coin, Quote } from './core'
import type { DraftRecord, Snapshot, Entry } from './api'
import { proposal, type Proposal } from './proposal'
import { unpack } from './vault'

export type Saved = {proposal:Proposal; quote:Quote; address:string; encrypted:DraftRecord}
export type Reservation = {
  orderId:string; txid:string; amount:number; state:Entry['state']; marketAddress:string
}
const prefix='web3ai.fund.'
const hex=(s:unknown)=>typeof s==='string' && /^[0-9a-f]{64}$/.test(s)
const outpoint=(coin:Coin)=>coin.txid+':'+coin.vout
const corrupt=()=>Error('无法核对社区备款记录，请保留原浏览器配置并联系团队核账，勿重新付款。')

// Chrome storage can reorder keys. Compare the actual values, including inputs.
const canonical=(data:unknown)=>JSON.stringify(data,(_,v)=>(
  v && typeof v==='object' && !Array.isArray(v) ?
    Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v
))
export const same=(a:unknown,b:unknown)=>canonical(a)===canonical(b)

async function receipts(address:string) {
  const state=await chrome.storage.local.get(null)
  const saved:Saved[]=[]
  const seen=new Set<string>()
  for (const [key,value] of Object.entries(state)) {
    if (!key.startsWith(prefix)) continue
    const record=value as Saved
    const p=proposal(record?.proposal), q=record?.quote, e=record?.encrypted
    if (!p || key!==prefix+p.orderId || record.address!==address ||
        !hex(e?.txid) || seen.has(e.txid) || !e.sealed?.ciphertext ||
        q?.to!==p.marketAddress || e.to!==q.to || q.amount!==Number(p.price)+100000 ||
        e.amount!==q.amount || e.fee!==50000 || q.fee!==e.fee ||
        !Array.isArray(q.inputs) || !q.inputs.length || q.inputs.length>4 ||
        !q.inputs.every(c=>hex(c?.txid) && Number.isSafeInteger(c.vout) &&
          c.vout>=0 && c.vout<=0xffffffff && Number.isSafeInteger(c.amount) && c.amount>0))
      throw corrupt()
    seen.add(e.txid)
    saved.push(record)
  }
  // The first R9 preview used a single pending ID. Require its original
  // per-order record as well, so a partial upgrade cannot release that input.
  if (state.communityPending!==undefined && !seen.has(state.communityPending)) throw corrupt()
  return saved
}

export async function receiptFor(seed:Uint8Array, saved:Saved) {
  const decrypted=await unpack(seed,saved.encrypted)
  const r=JSON.parse(decrypted.raw)
  if (!same(r.proposal,saved.proposal) || !same(r.quote,saved.quote) ||
      r.address!==saved.address || r.txId!==decrypted.txid ||
      typeof r.raw!=='string' || !/^(?:[0-9a-f]{2}){1,16000}$/.test(r.raw)) throw corrupt()
  return {raw:r.raw as string,txId:decrypted.txid}
}

// Invoked under xchain-payment immediately before either kind of new signature.
// The encrypted receipt authenticates the complete input list, even if the
// local summary changed between the preview and the confirmation screen.
export async function checkInputs(seed:Uint8Array,address:string,inputs:readonly Coin[]) {
  const selected=new Set(inputs.map(outpoint))
  for (const record of await receipts(address)) {
    await receiptFor(seed,record)
    if (record.quote.inputs.some(c=>selected.has(outpoint(c))))
      throw Error('付款输入已用于社区备款，请刷新并核对原订单。')
  }
}

export async function applyReservations(s:Snapshot) {
  const recorded=await receipts(s.address)
  const visible=new Set(s.utxos.map(outpoint))
  const reserved=new Set<string>()
  s.reservations=[]
  for (const {proposal:p,quote:q,encrypted:e} of recorded) {
    const entry=s.history.find(v=>v.txid===e.txid && v.delta<0)
    const ids=q.inputs.map(outpoint)
    // Even after confirmation an outpoint can reappear after a reorg.
    // Filter by exact txid:vout, never by amount, age, sender or order status.
    for (const id of ids) reserved.add(id)
    if (entry?.state==='confirmed' && entry.confirmations>0 && !ids.some(id=>visible.has(id))) continue
    s.reservations.push({orderId:p.orderId,txid:e.txid,marketAddress:p.marketAddress,
      amount:q.amount+q.fee,state:entry?.state==='confirmed'?'unknown':entry?.state||'unknown'})
  }
  const available=s.available
  s.utxos=s.utxos.filter(c=>!reserved.has(outpoint(c)))
  s.available=s.utxos.reduce((n,c)=>n+c.amount,0)
  s.reserved=available-s.available
  return s
}

// Keep upstream's conservative hold for ordinary outgoing transfers only.
export function pendingOrdinary(s:Snapshot) {
  return s.history.some(e=>e.delta<0 && e.state!=='confirmed' &&
    !s.reservations.some(r=>r.txid===e.txid))
}
