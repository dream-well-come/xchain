// 身份与原交易的节点复核需独立专家审查。
import {
  address,
  errors,
  Failure,
  isHex,
  requireOk,
  sameAccount,
  shape,
  type Code,
  type Keys,
  type Snapshot,
  type RequestV1,
} from './check'
import { inventory } from '../unified'
import type { Vault } from '../vault'
import { validNetwork } from '../network'

export type Wallet = { keys: Keys; boxes: Vault[]; api: string }
export type Grant = {
  address: string
  did: string | null
  status: string
  api: string
  epoch?: string
}
export type Context = {
  request: RequestV1
  origin: string
  ends: number
  grant?: Grant
}
export function authKey(origin: string) {
  return 'xchain.auth.' + origin
}
export async function wallet(): Promise<Wallet | undefined> {
  return (await inventory()).bundle?.protocol
}
export async function grantFor(origin: string): Promise<Grant | undefined> {
  const key = authKey(origin)
  const data = await chrome.storage.local.get([key, 'unifiedEpoch'])
  const grant = data[key] as Grant | undefined
  if (
    grant?.api === __API__ &&
    typeof data.unifiedEpoch === 'string' &&
    grant.epoch === data.unifiedEpoch
  )
    return grant
}
export function sameBranch(a: { height: number; tip: string }, b: { height: number; tip: string }) {
  requireOk(
    Number.isSafeInteger(b.height) &&
      b.height >= 0 &&
      isHex(b.tip, 32) &&
      a.height === b.height &&
      a.tip === b.tip,
    'NETWORK',
  )
}
// Only these two read-only endpoints may repeat, once on an explicit 429.
// Share the original signal so waiting cannot extend the 12s request budget.
async function readStatusOrCheck(body?: string) {
  const signal = AbortSignal.timeout(12000)
  const request = () =>
    fetch(__API__ + (body === undefined ? '/v1/status' : '/v1/protocol/check'), {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal,
      body,
    })
  const first = await request()
  if (first.status !== 429) return first
  const after = first.headers.get('Retry-After')?.trim()
  await first.body?.cancel().catch(() => {})
  requireOk(after && /^\d+$/.test(after), 'UNAVAILABLE')
  const delay = Math.min(10, Number(after)) * 1000
  signal.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, delay)
    function abort() {
      clearTimeout(timer)
      reject(new Failure('UNAVAILABLE'))
    }
    signal.addEventListener('abort', abort, { once: true })
  })
  signal.throwIfAborted()
  return request()
}
export async function query(keys: Keys, request?: RequestV1, ordinaryAddress?: string) {
  const res = await readStatusOrCheck(
    JSON.stringify({
      action: request?.action ?? 'connect',
      params: request?.params ?? {},
      ...keys,
      ...(request?.action === 'signLock' && ordinaryAddress ? { ordinaryAddress } : {}),
    }),
  )
  const value = await res.json().catch(() => null)
  if (!res.ok) {
    const code = value?.code ?? value?.detail?.code ?? value?.error?.code
    throw new Failure(
      typeof code === 'string' && Object.hasOwn(errors, code) ? (code as Code) : 'UNAVAILABLE',
    )
  }
  requireOk(value && typeof value === 'object', 'UNAVAILABLE')
  sameBranch(value, value)
  if (request) {
    shape(value, 'digest height tip')
    requireOk(isHex(value.digest, 32))
  }
  return value
}
// Each review starts here, including previously authorized connections and
// message prompts. A transaction check in the same review must match this tip.
export async function identity(keys: Keys): Promise<Snapshot> {
  const res = await readStatusOrCheck()
  requireOk(res.ok, 'UNAVAILABLE')
  const status: unknown = await res.json().catch(() => null)
  requireOk(validNetwork(status, __API__), 'NETWORK')
  const data = (await query(keys)) as Snapshot
  sameBranch(status, data)
  shape(data, 'account publicKey refundPublicKey did address network height tip status')
  shape(data.account, 'keys delay')
  requireOk(data.network === 'xctest2', 'NETWORK')
  requireOk(
    ['unregistered', 'active', 'pending', 'conflict', 'recovering'].includes(data.status) &&
      (data.did === null || isHex(data.did, 32)) &&
      (data.status !== 'active' || !!data.did) &&
      (data.status !== 'unregistered' || data.did === null) &&
      data.publicKey === keys.publicKey &&
      data.refundPublicKey === keys.refundPublicKey &&
      Array.isArray(data.account.keys) &&
      sameAccount(data.account, keys.account) &&
      data.address === address(keys.account),
    'IDENTITY',
  )
  return data
}
export function grantOf(s: Snapshot): Grant {
  return { address: s.address, did: s.did, status: s.status, api: __API__ }
}
export function checkGrant(c: Context, s: Snapshot) {
  requireOk(c.grant?.api === __API__ && c.grant.address === s.address, 'DENIED')
  if (c.request.action === 'signRefund') return
  requireOk(c.grant.did === s.did && c.grant.status === s.status, 'IDENTITY')
  const session =
    c.request.action === 'signMessage' &&
    'purpose' in c.request.params &&
    c.request.params.purpose === 'session'
  if (c.request.action === 'connect') requireOk(s.status === 'unregistered', 'IDENTITY')
  // Authentication can be needed to locate an old refund even if new business is suspended.
  // The registered purpose is signed in its own scope and cannot authorize an order or payment.
  else requireOk(s.status === 'active' || session, 'IDENTITY')
}
