// The extension owns the node list. No node URL or request path is supplied by
// a web page, transaction ticket, wallet backup or node response.
import { followerApi, validNetwork } from './network'
import { communities, remote } from './routes'
import { Failure, isHex, requireOk, shape } from './protocol/check'

export const nodeSetting = 'independentNodes'
export class NodeError extends Error {}
class Offline extends NodeError {}
type Branch = { origin: string; tip: string; height: number }
type Transaction = {
  txid: string; state: 'pending' | 'confirmed' | 'detached' | 'unknown'
  height: number | null; confirmations: number
}
type Claim = { lockTxId: string; txid: string; secret: string; height: number; confirmations: number }
const excludedHosts = new Set([remote, __FAUCET__, ...communities].map(url => new URL(url).hostname))

function originOf(input: string) {
  const raw = input.trim()
  const invalid = () => new NodeError('请填写独立钱包服务的 HTTPS 域名，可带端口。不要填写用户名、路径、参数或 RPC 地址。')
  if (raw.length > 270 || !/^https:\/\/[a-z0-9.\-]+(:[1-9]\d{0,4})?\/?$/i.test(raw)) throw invalid()
  let u: URL
  try { u = new URL(raw) } catch { throw invalid() }
  const host = u.hostname
  if (host.length > 253 || !host.includes('.') || !/[a-z]$/.test(host) ||
      host.split('.').some(x => !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(x)) ||
      /\.(local|localhost|home\.arpa)$/.test(host)) throw invalid()
  if (excludedHosts.has(host)) throw new NodeError('请使用独立恢复服务，普通钱包、领币和社区域名无法办理独立退款。')
  return u.origin
}

// Chrome scopes HTTPS permissions to a host, not a port. Only the exact
// user-chosen origin (including its port) is ever used as a fetch target.
const permission = (origin: string) => ({ origins: ['https://' + new URL(origin).hostname + '/*'] })
export async function nodes(): Promise<string[]> {
  const value = (await chrome.storage.local.get(nodeSetting))[nodeSetting] ?? []
  if (!Array.isArray(value) || value.length > 6 || new Set(value).size !== value.length)
    throw new NodeError('节点配置有误，请重新配置。')
  // Older previews allowed the ordinary wallet endpoint. Ignore obsolete
  // entries without disabling otherwise valid nodes or the local follower.
  const saved = value.filter(x => {
    try { return typeof x === 'string' && originOf(x) === x }
    catch { return false }
  })
  return [...saved, followerApi]
}

async function revoke(origin: string, remaining: string[]) {
  const host = new URL(origin).hostname
  if (![remote, ...communities, ...remaining].some(x => new URL(x).hostname === host))
    await chrome.permissions.remove(permission(origin))
}

export async function addNode(input: string) {
  const origin = originOf(input)
  // Called directly by a user click, before any asynchronous operation.
  if (!await chrome.permissions.request(permission(origin)))
    throw new NodeError('未授权访问此节点，未保存。')
  return navigator.locks.request(nodeSetting, async () => {
    const current = await nodes()
    try {
      const saved = current.filter(x => x !== followerApi && x !== origin)
      if (saved.length >= 6) throw new NodeError('最多保存 6 个独立 HTTPS 节点。')
      const info = await network(origin)
      await chrome.storage.local.set({[nodeSetting]:[origin,...saved]})
      return info
    } catch (error) {
      await revoke(origin,current).catch(() => {})
      throw error
    }
  })
}

export async function removeNode(origin: string) {
  await navigator.locks.request(nodeSetting, async () => {
    const current = await nodes()
    requireOk(origin !== followerApi && current.includes(origin))
    const remaining = current.filter(x => x !== followerApi && x !== origin)
    await chrome.storage.local.set({[nodeSetting]:remaining})
    await revoke(origin,remaining)
  })
}

async function request(origin: string, path: string, payload?: object) {
  if (path !== 'status') requireOk((await nodes()).includes(origin),'NETWORK')
  if (origin !== followerApi && !await chrome.permissions.contains(permission(origin)))
    throw new Offline('未授权访问节点，请重新添加。')
  const url = origin + '/v1/' + path
  try {
    const res = await fetch(url, {
      credentials:'omit', referrerPolicy:'no-referrer', cache:'no-store', redirect:'error',
      signal:AbortSignal.timeout(path === 'status' ? 6000 : 30000),
      method: payload ? 'POST' : 'GET', headers: payload ? { 'Content-Type':'application/json' } : {},
      body: payload && JSON.stringify(payload),
    })
    if ([404,408,429].includes(res.status) || res.status >= 500)
      throw new Offline('节点暂时无法提供这项服务，或未查到领取记录。')
    requireOk(res.url === url && !res.redirected && res.body, 'NETWORK')
    const reader = res.body.getReader()
    const decoder = new TextDecoder('utf-8',{fatal:true})
    let text = '', size = 0
    try {
      while (true) {
        const {done,value} = await reader.read()
        if (done) break
        size += value.length
        requireOk(size <= 16384,'NETWORK')
        text += decoder.decode(value,{stream:true})
      }
    } finally { await reader.cancel().catch(() => {}) }
    const v = JSON.parse(text + decoder.decode())
    requireOk(!!v && typeof v === 'object' && !Array.isArray(v),'NETWORK')
    if (!res.ok) {
      if (['EARLY','REPLAY','NETWORK'].includes(v.code)) throw new Failure(v.code)
      throw new Failure(res.status === 409 ? 'MISMATCH' : 'UNAVAILABLE')
    }
    return v
  } catch (error) {
    if (error instanceof Failure || error instanceof NodeError) throw error
    if (error instanceof SyntaxError) throw new Failure('NETWORK')
    throw new Offline('无法连接独立节点，请核对节点设置。')
  }
}

async function network(origin: string): Promise<Branch> {
  const value = await request(origin,'status')
  requireOk(validNetwork(value,origin) && value.height < 500000000,'NETWORK')
  if (origin !== followerApi && (!('recovery' in value) || value.recovery !== 'xctest2/recovery/1'))
    throw new Offline('该节点未提供独立退款和领取查询服务。')
  return { origin, height:value.height, tip:value.tip }
}

// Only status probes run in parallel. Do not send order data to a stale node.
// Never retry a signed operation, or treat a protocol refusal as a transport failure.
export async function readNode<T>(read: (node: Branch) => Promise<T>): Promise<T> {
  const probes = await Promise.all((await nodes()).map(async origin => {
    try { return await network(origin) }
    catch (error) {
      if (!(error instanceof Offline)) throw error
    }
  }))
  const available = probes.filter((x): x is Branch => !!x)
  const height = Math.max(...available.map(x => x.height))
  const current = available.filter(n => n.height === height)
  if (new Set(current.map(x => x.tip)).size > 1) throw new NodeError('节点在同一高度报告了不同区块，已暂停。请稍后复查。')
  let failure = new Offline('没有可用的独立节点。请添加可信 HTTPS 节点，或启动本机 24972 服务。')
  for (const node of current) {
    try {
      const result = await read(node)
      await recheckNode(node)
      return result
    } catch (error) {
      if (!(error instanceof Offline)) throw error
      failure = error
    }
  }
  throw failure
}

export async function recheckNode(node: Branch) {
  requireOk((await nodes()).includes(node.origin),'NETWORK')
  const fresh = await network(node.origin)
  requireOk(fresh.tip === node.tip && fresh.height === node.height,'NETWORK')
}

export async function refundRequest(node: Branch, operation: 'check'|'preflight'|'broadcast', body: object) {
  return request(node.origin, 'protocol/' + operation, body)
}

function confirmed(node: Branch, record: Claim | Transaction) {
  const h = record.height
  requireOk(typeof h === 'number' && Number.isSafeInteger(h) && h > 0 && h <= node.height &&
            record.confirmations === node.height - h + 1, 'NETWORK')
}

export async function lookupTransaction(txid: string) {
  requireOk(isHex(txid,32) && txid !== '0'.repeat(64),'INVALID')
  return readNode(async node => {
    const t: Transaction = await request(node.origin,'tx/'+txid)
    shape(t,'txid state height confirmations')
    requireOk(t.txid === txid)
    if (t.state === 'confirmed') confirmed(node,t)
    else requireOk(['pending','detached','unknown'].includes(t.state) && t.height === null && t.confirmations === 0)
    return {...t,origin:node.origin}
  })
}

export async function lookupClaim(lockTxId: string): Promise<Claim> {
  requireOk(isHex(lockTxId,32) && lockTxId !== '0'.repeat(64),'INVALID')
  return readNode(async node => {
    const c: Claim = await request(node.origin,'claim/'+lockTxId)
    shape(c,'lockTxId txid secret height confirmations')
    requireOk(c.lockTxId === lockTxId && isHex(c.secret,32) && isHex(c.txid,32) &&
      c.txid !== lockTxId && c.txid !== '0'.repeat(64))
    confirmed(node,c)
    return c
  })
}
