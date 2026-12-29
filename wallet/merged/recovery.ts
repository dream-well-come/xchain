import './app.css'
import { inventory, unlockProtocol } from './unified'
import { unpack } from './vault'
import { isHex, requireOk } from './protocol/check'
import { lookupClaim, NodeError, nodeSetting } from './nodes'
import { checkRecord, purchaseKey, readPurchase, type Recovery } from './order-ticket'
import type { DraftRecord } from './api'
// @ts-expect-error Shared JS from the community build. No runtime website imports.
import { openOrder } from './delivery/open-delivery.js'
// @ts-expect-error Same file format and streaming verifier as the original checkout.
import { digest, legacy } from './delivery/vault.js'
// @ts-expect-error Local copy of the community's download policy.
import { prepareDownload } from './delivery/file-format.js'

const el = (id: string) => document.getElementById(id) as HTMLInputElement
const link = (id: string) => document.getElementById(id) as HTMLAnchorElement
const saved = document.getElementById('saved') as HTMLSelectElement
const status = (text: string) => { el('status').textContent = text }
const records = new Map<string,DraftRecord>()
let work = new AbortController()
let expiry: ReturnType<typeof setTimeout> | undefined

function clear(id: string) {
  const a = link(id)
  if (a.href) URL.revokeObjectURL(a.href)
  a.removeAttribute('href')
  a.hidden = true
}
function show(id: string, data: Blob, name: string) {
  clear(id)
  const a = link(id)
  a.href = URL.createObjectURL(data)
  a.download = name
  a.hidden = false
}
function reset() {
  work.abort()
  work = new AbortController()
  clearTimeout(expiry)
  clear('download')
  el('recover').disabled = false
  status('')
}
function select() {
  reset()
  clear('export')
  el('password').value = el('secret').value = el('file').value = el('cipher').value = ''
  const record = records.get(saved.value)
  el('external').hidden = !!record
  if (record) show('export',new Blob([JSON.stringify(record)]),'purchase-' + record.txid + '.xck')
}

async function restore() {
  reset()
  const { signal } = work
  el('recover').disabled = true
  const password = el('password').value
  const secret = el('secret').value.trim()
  el('password').value = el('secret').value = ''
  let error = '请选取原单的加密凭据和密文，或完整恢复包。'
  try {
    const backup = el('file').files?.[0]
    const { record, cipher: included } = saved.value
      ? {record:records.get(saved.value), cipher:undefined} : await readPurchase(backup!)
    const cipher = el('cipher').files?.[0] || included
    requireOk(record && cipher && !(included && el('cipher').files?.length))
    checkRecord(record)
    error = '请先恢复原钱包，并核对密码和加密凭据。'
    const { bundle } = await inventory()
    requireOk(bundle && password)
    const seed = await unlockProtocol(bundle, password, false)
    let data
    try { data = JSON.parse((await unpack(seed,record)).raw) }
    finally { seed.fill(0) }
    const { ticket } = data
    const r: Recovery = data.recovery
    requireOk(ticket.lockTxId === record.txid && ticket.payment[4] === r.secretHash)
    signal.throwIfAborted()
    status('正在校验本机密文…')
    error = '密文与订单不符，请核对原始文件或请卖家补发原单密文。'
    requireOk(cipher.size === r.size && await digest(cipher,signal) === r.digest)
    signal.throwIfAborted()
    let disclosed = secret
    if (!secret) {
      status('正在查询已确认的领取记录…')
      error = '未核实本单的有效领取记录，请检查独立节点和交易状态。'
      const claim = await lookupClaim(record.txid)
      const height = ticket.payment[0]
      requireOk(claim.height >= height + 6 && claim.height <= height + 36)
      disclosed = claim.secret
    }
    signal.throwIfAborted()
    error = '领取秘密、钥匙或文件指纹与原单不匹配，请核对来源。'
    const c = JSON.parse(r.context)
    const fingerprint = c.length === 17 ? c[16] : c[6]
    const packet = { iv:r.iv, cipher: cipher.size <= legacy + 16 ? await cipher.arrayBuffer() : cipher }
    const { file } = await openOrder({context:r.context,listing:{fingerprint}}, packet, r, disclosed, signal)
    const { blob, name, warning } = await prepareDownload(file, 'data', signal)
    requireOk((await inventory()).bundle?.proof === bundle.proof)
    signal.throwIfAborted()
    show('download',blob,name)
    status((secret ? '离线核验通过，未查询结算状态。' : '已核实领取记录。') +
      '文件指纹一致，请在 5 分钟内保存。' + warning + '\n订单 ' + c[1] + '\n锁款 ' + record.txid)
    expiry = setTimeout(reset,300000)
  } catch (e) {
    if (!signal.aborted) status(e instanceof NodeError ? e.message : error)
  } finally {
    if (!signal.aborted) el('recover').disabled = false
  }
}

saved.onchange = select
el('recover').onclick = restore
for (const id of ['file','cipher','secret','password']) el(id).oninput = reset
function close() { select(); clear('export') }
window.addEventListener('pagehide',close)
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.unifiedEpoch || changes.unifiedWallet || changes.lockedAt || changes[nodeSetting])) {
    select()
    status('钱包或节点设置已变更，请重新选择。')
  }
})
const names = chrome.storage.local.getKeys?.() ?? chrome.storage.local.get(null).then(Object.keys)
void names.then(keys => chrome.storage.local.get(keys.filter(k => k.startsWith(purchaseKey(''))))).then(all => {
  for (const [name,record] of Object.entries(all)) {
    if (!name.startsWith(purchaseKey('')) || !isHex(record?.txid,32) || name !== purchaseKey(record.txid)) continue
    try { checkRecord(record) } catch { continue }
    records.set(record.txid,record)
    saved.add(new Option(new Date(record.time).toLocaleString() + ' · ' + record.txid, record.txid))
  }
}).catch(() => status('无法读取本机凭据，可选择备份文件。'))
