import { combinedEnabled } from '../portfolio'
// 来源白名单、请求寿命及逐站授权需独立专家审查。
import {
  address,
  errors,
  Failure,
  fromSender,
  isHex,
  problem,
  requireOk,
  validateRequest,
  type Code,
  type RequestV1,
} from './check'
import { inventory } from '../unified'
import { authKey, grantFor, grantOf, identity, wallet, type Context, type Grant } from './state'

chrome.runtime.onInstalled.addListener(async (details) => {
  await chrome.storage.local.setAccessLevel({
    accessLevel: 'TRUSTED_CONTEXTS',
  })
  if (details.reason === 'update') await chrome.storage.local.remove('access')
  if (details.reason === 'install')
    await chrome.tabs.create({ url: chrome.runtime.getURL('index.html') })
})
const page = chrome.runtime.getURL('protocol.html')
type Pending = Context & {
  token: string
  tab: number
  windowId?: number
  closed: boolean
  reply: (data: unknown) => void
}
let active: Pending | undefined
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !active) return
  // Initial wallet creation has no old value and belongs to the pending connection.
  if (
    changes.lockedAt ||
    changes.unifiedEpoch?.oldValue !== undefined ||
    changes.unifiedWallet?.oldValue !== undefined
  )
    finish(active, 'DENIED')
})
const fail = (id: string, code: Code) => ({
  v: 1,
  id,
  ok: false,
  error: { code, message: errors[code] },
})
function finish(p: Pending, code?: Code, result?: unknown) {
  if (active !== p) return
  p.closed = true
  active = undefined
  p.reply(code ? fail(p.request.id, code) : { v: 1, id: p.request.id, ok: true, result })
  if (p.windowId !== undefined) void chrome.windows.remove(p.windowId).catch(() => {})
}
function ensure(p: Pending) {
  requireOk(active === p && !p.closed, 'DENIED')
  requireOk(Date.now() < p.ends, 'EXPIRED')
}
async function allow(p: Pending, grant: Grant) {
  ensure(p)
  const key = authKey(p.origin)
  const { unifiedEpoch: epoch } = await chrome.storage.local.get('unifiedEpoch')
  const w = await wallet()
  requireOk(
    typeof epoch === 'string' &&
      w &&
      grant.address === address(w.keys.account) &&
      (!p.grant || p.grant.epoch === epoch),
    'DENIED',
  )
  ensure(p)
  await chrome.storage.local.set({ [key]: { ...grant, epoch } })
  requireOk((await grantFor(p.origin))?.epoch === epoch, 'DENIED')
  if (p.closed) await chrome.storage.local.remove(key)
  ensure(p)
}
async function begin(p: Pending) {
  const { request: r, origin } = p
  // Persist each consumed id even when the user refuses. No parameters or signatures are persisted.
  const used = 'xchain.used.' + origin + '.' + r.id
  requireOk(!(await chrome.storage.local.get(used))[used], 'REPLAY')
  await chrome.storage.local.set({ [used]: true })
  ensure(p)
  const w = await wallet()
  const grant = await grantFor(origin)
  if (grant && w && grant.address === address(w.keys.account)) p.grant = grant
  const connect = r.action === 'connect' && !('registration' in r.params)
  if (!connect) requireOk(p.grant, 'DENIED')
  if (connect && p.grant && w) {
    const s = await identity(w.keys)
    requireOk(s.address === p.grant.address, 'IDENTITY')
    await navigator.locks.request('xchain-vault', () => allow(p, grantOf(s)))
    return finish(p, undefined, combinedEnabled() ? { ...s, walletFunding: true } : s)
  }
  ensure(p)
  const win = await chrome.windows.create({
    type: 'popup',
    url: page + '#' + p.token,
    focused: true,
    width: 510,
    height: 780,
  })
  if (p.closed && win?.id !== undefined) {
    await chrome.windows.remove(win.id)
    return
  }
  requireOk(win?.id !== undefined, 'UNAVAILABLE')
  p.windowId = win.id
}
chrome.runtime.onMessageExternal.addListener((request: RequestV1, sender, reply) => {
  const id = isHex(request?.id, 16) ? request.id : ''
  try {
    const origin = fromSender(sender)
    validateRequest(request)
    if (active && Date.now() >= active.ends) finish(active, 'EXPIRED')
    if (active && active.origin === origin && active.request.id === id) throw new Failure('REPLAY')
    requireOk(!active, 'BUSY')
    const p: Pending = {
      request,
      origin,
      ends: Date.now() + 180000,
      token: crypto.randomUUID(),
      closed: false,
      reply,
      tab: sender.tab!.id!,
    }
    active = p
    setTimeout(() => finish(p, 'EXPIRED'), 180000)
    void begin(p).catch((e) => finish(p, problem(e)))
    return true
  } catch (e) {
    reply(fail(id, problem(e)))
    return false
  }
})
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0) return false
  if (sender.url === page && message.kind === 'revoke') {
    const origin = message.origin
    if (active && active.origin === origin) finish(active, 'DENIED')
    void chrome.storage.local.remove(authKey(origin)).then(
      () => respond(true),
      () => respond(false),
    )
    return true
  }
  const p = active
  if (
    !p ||
    message.token !== p.token ||
    sender.url !== page + '#' + p.token ||
    (p.windowId !== undefined && sender.tab?.windowId !== p.windowId)
  ) {
    respond(false)
    return false
  }
  try {
    ensure(p)
    if (message.kind === 'read') {
      const { origin, request, ends, grant } = p
      respond({ origin, request, ends, grant })
    } else if (message.kind === 'ping') respond(true)
    else if (message.kind === 'fail') {
      const code = message.code
      finish(p, Object.hasOwn(errors, code) ? code : 'DENIED')
      respond(true)
    } else if (message.kind === 'approve') {
      const connect = p.request.action === 'connect' && !('registration' in p.request.params)
      void navigator.locks
        .request('xchain-vault', async () => {
          ensure(p)
          const current = (await inventory()).bundle
          requireOk(current && current.proof === message.proof, 'DENIED')
          if (connect) await allow(p, grantOf(message.result))
          else {
            requireOk(
              p.grant && JSON.stringify(await grantFor(p.origin)) === JSON.stringify(p.grant),
              'DENIED',
            )
          }
          ensure(p)
          finish(p, undefined, message.result)
          respond(true)
        })
        .catch((e) => {
          finish(p, problem(e))
          respond(false)
        })
      return true
    } else respond(false)
  } catch (e) {
    finish(p, problem(e))
    respond(false)
  }
  return false
})
chrome.windows.onRemoved.addListener((id) => {
  if (active?.windowId === id) finish(active, 'DENIED')
})
chrome.tabs.onUpdated.addListener((id, change) => {
  if (active?.tab === id && change.status === 'loading') finish(active, 'DENIED')
})
chrome.tabs.onRemoved.addListener((id) => {
  if (active?.tab === id) finish(active, 'DENIED')
})
chrome.tabs.onReplaced.addListener((_new, old) => {
  if (active?.tab === old) finish(active, 'DENIED')
})
