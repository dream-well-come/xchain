import './app.css'
import { inventory, unlockProtocol, type Bundle } from './unified'
import { inspect, isHex, requireOk, Failure, address } from './protocol/check'
import { signRequest } from './protocol/keys'
import { money } from './api'
import { followerApi } from './network'
import { addNode, removeNode, nodes, readNode, recheckNode, refundRequest, lookupTransaction, nodeSetting, NodeError } from './nodes'
import { market } from './routes'
import { readPurchase, schema as purchaseSchema } from './order-ticket'
import { unpack } from './vault'
import { refundPlan, signed } from './refund-ticket'

const el = (id: string) => document.getElementById(id) as HTMLInputElement
const saved = document.getElementById('saved') as HTMLSelectElement
const status = (text: string) => { el('status').textContent = text }
const lockKey = (id: string) => 'refund.lock.' + id
const journalKey = (id: string) => 'refund.sent.' + id
const storage = async (key: string) => (await chrome.storage.local.get(key))[key]
type Plan = ReturnType<typeof refundPlan>
let busy = false, active = true
type NodeTip = Parameters<typeof recheckNode>[0]
let preview: { bundle: Bundle; plan: Plan; digest: string; node: NodeTip; expires: number } | undefined

async function check(node: NodeTip, plan: Plan, bundle: Bundle) {
  const keys = bundle.protocol.keys
  const { req } = plan
  const { digest } = inspect(req, keys, node.height, market)
  const body = { ...keys, action: req.action, params: req.params }
  const result = await refundRequest(node, 'check', body)
  requireOk(result.height === node.height && result.tip === node.tip, 'NETWORK')
  requireOk(result.digest === digest)
  return { node, digest, body }
}

function reset() {
  preview = undefined
  el('review').hidden = true
  el('details').replaceChildren()
  el('confirm').checked = false
  el('password').value = el('readpass').value = ''
  status('')
}

async function read() {
  const password = el('readpass').value
  reset()
  const { bundle } = await inventory()
  requireOk(bundle, 'IDENTITY')
  const id = saved.value || el('expected').value.trim()
  requireOk(isHex(id,32) && id !== '0'.repeat(64),'INVALID')
  const sent = await storage(journalKey(id))
  if (sent !== undefined) {
    requireOk(isHex(sent,32))
    status('正在核对原退款，勿重复提交。')
    const result = await lookupTransaction(sent)
    const confirmed = result.state === 'confirmed'
    return status((confirmed ? '退款已确认' : result.state === 'pending' ? '退款待确认' :
      '原退款撤块或结果不明，请保留原交易并联系独立节点核查，勿重复提交') + '\n' + sent + '\n查询节点 ' + result.origin)
  }
  let ticket
  const file = el('file').files?.[0]
  if (saved.value || purchaseFile()) {
    const sealed = saved.value ? await storage(lockKey(id)) : (await readPurchase(file!)).record
    requireOk(sealed?.txid === id && sealed.to === (saved.value ? 'xctest2/refund/1' : purchaseSchema))
    const seed = await unlockProtocol(bundle, password, false)
    try {
      const data = JSON.parse((await unpack(seed,sealed)).raw)
      ticket = saved.value ? data : data.ticket
    } finally { seed.fill(0) }
  } else {
    requireOk(file && file.size > 0 && file.size <= 16384, 'INVALID')
    ticket = JSON.parse(await file.text())
    if (ticket?.schema === 'xctest2/refund/1' && !ticket.accounts)
      return status('旧凭据缺少公开账户描述。可选本机签过的锁款、重新导出凭据，或用原 SDK 凭据办理。')
  }
  const plan = refundPlan(ticket,id,bundle.protocol.keys)
  const p = plan.payment
  status('正在核对独立节点上的原锁款与可退款高度…')
  const { node, digest } = await readNode(n => check(n,plan,bundle))
  requireOk(active, 'EXPIRED')
  const fields = [
    ['本次核对及提交节点', node.origin], ['原锁款交易', id], ['锁款高度', String(p.block)], ['当前高度', String(node.height)],
    ['最早退款区块', String(p.block+p.margin+1)], ['退回本金', money(p.amount)+' 测试币'],
    ['从锁款预留中扣除的手续费', money(p.fee)+' 测试币'], ['本金退回原账户', plan.destination],
    ['签退钥匙指纹',p.refundKey],
  ]
  for (const [label,value] of fields) {
    const line = document.createElement('div'), code = document.createElement('code')
    code.textContent = value
    line.append(label,code)
    el('details').append(line)
  }
  preview = { bundle, plan, digest, node, expires: Date.now()+180000 }
  status(plan.destination === address(bundle.protocol.keys.account) ? '已到退款高度，确认后退回原账户。' :
    '注意，原收款账户与本钱包不同。本钱包只有签退权，无法更改原收款账户。')
  el('review').hidden = false
}

async function submit() {
  const initial = preview, pass = el('password').value
  el('password').value = ''
  if (!initial || !pass || !el('confirm').checked) return status('请先核对并确认原收款账户，输入钱包密码。')
  const {bundle,plan,digest,node,expires} = initial
  const key = journalKey(plan.expected)
  const guard = async () => {
    requireOk(active && !document.hidden && preview === initial && el('confirm').checked &&
      Date.now() < expires, 'EXPIRED')
    requireOk((await inventory()).bundle?.proof === bundle.proof,'IDENTITY')
    requireOk((await storage(key)) === undefined, 'REPLAY')
  }
  await navigator.locks.request('xchain-payment', () => navigator.locks.request('xchain-vault', async () => {
    await guard()
    status('正在复核原锁款和区块…')
    // Pin the reviewed branch and service. A new node needs a new preview.
    await recheckNode(node)
    const current = await check(node,plan,bundle)
    requireOk(digest === current.digest,'NETWORK')
    const seed = await unlockProtocol(bundle, pass, true)
    let tx
    try {
      await guard()
      const result = signRequest(seed,plan.req,bundle.protocol.keys,node.height,market,digest)
      tx = signed(plan.raw,result,plan.redeem)
    } finally { seed.fill(0) }
    const payload = {...current.body,raw:tx.raw}
    // A remote preflight would already hand the node a spendable signature.
    // Remote broadcast performs the same SDK preflight internally, once journalled.
    if (node.origin === followerApi)
      requireOk((await refundRequest(node,'preflight',payload)).txid === tx.txid)
    await recheckNode(node)
    await guard()
    // A lost response is not rejection. Persist before broadcast and only look
    // up this exact signed txid on later attempts, including after a restart.
    await chrome.storage.local.set({[key]:tx.txid})
    reset()
    try {
      requireOk((await refundRequest(node,'broadcast',payload)).txid === tx.txid)
      status('已提交退款，等待区块确认。点「核对原锁款」可查询进度。\n'+tx.txid)
    } catch {
      status('提交结果未知，请核对以下退款交易，勿重复签名。\n'+tx.txid)
    }
  }))
}

async function run(action: () => Promise<void>) {
  if (busy) return
  busy = true
  const controls = [...document.querySelectorAll('input,button,select')]
  controls.forEach(c => c.setAttribute('disabled',''))
  try { await action() }
  catch (error) {
    reset()
    status(error instanceof Failure || error instanceof NodeError ? error.message :
      error instanceof SyntaxError ? '退款凭据格式错误。' :
      error instanceof TypeError || error instanceof DOMException ? '请检查独立节点网络连接与访问权限。' :
      '请核对钱包密码、原退款凭据及独立节点。')
  } finally {
    busy = false
    controls.forEach(c => c.removeAttribute('disabled'))
  }
}
const purchaseFile = () => /[.](xcp|xck)$/i.test(el('file').files?.[0]?.name ?? '')
saved.onchange = el('file').onchange = () => {
  reset()
  el('external').hidden = !!saved.value
  el('unlock').hidden = !saved.value && !purchaseFile()
}
el('expected').oninput = el('cancel').onclick = reset
el('check').onclick = () => void run(read)
el('submit').onclick = (e) => { if (e.isTrusted) void run(submit) }
window.addEventListener('pagehide',() => { active = false; reset() })
async function showNodes() {
  const list = el('nodes')
  const saved = await nodes()
  list.replaceChildren()
  for (const origin of saved) {
    const row = document.createElement('div'), name = document.createElement('span')
    name.textContent = origin === followerApi ? '本机 · ' + origin : origin
    row.append(name)
    if (origin !== followerApi) {
      const remove = document.createElement('button')
      remove.textContent = '移除'
      remove.onclick = e => {
        if (e.isTrusted) void run(async () => {
          reset()
          await removeNode(origin)
          await showNodes()
          status('已移除该节点。')
        })
      }
      row.append(remove)
    }
    list.append(row)
  }
}
function saveNode(input: string) {
  return run(async () => {
    reset()
    status('正在核对团队链检查点…')
    const info = await addNode(input)
    el('node-url').value = ''
    await showNodes()
    status('已保存 ' + info.origin + '，当前高度 ' + info.height + '。')
  })
}
el('add-node').onclick = e => { if (e.isTrusted) void saveNode(el('node-url').value) }
if (location.hash === '#node-settings') el('node-settings').setAttribute('open','')
chrome.storage.onChanged.addListener(c => {
  if (c.unifiedWallet || c.unifiedEpoch || c[nodeSetting]) reset()
  if (c[nodeSetting]) void showNodes().catch(() => status('请检查节点设置。'))
})
void showNodes().catch(() => status('请检查节点设置。'))
const keys = chrome.storage.local.getKeys?.() ?? chrome.storage.local.get(null).then(Object.keys)
void keys.then(keys => {
  for (const key of keys) {
    const id = key.slice(lockKey('').length)
    if (key === lockKey(id) && isHex(id,32)) saved.add(new Option(id.slice(0,12)+'…'+id.slice(-12),id))
  }
}).catch(() => status('无法列出本机记录，请导入凭据。'))
