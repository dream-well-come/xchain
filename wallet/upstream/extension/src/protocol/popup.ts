import { combinedEnabled } from '../portfolio'
import {
  address,
  errors,
  Failure,
  inspect,
  origins,
  problem,
  requireOk,
  validateRequest,
  type Row,
  keyHash,
} from './check'
import {
  checkGrant,
  grantFor,
  identity,
  query,
  sameBranch,
  wallet,
  type Context,
  type Wallet,
} from './state'
import { reviewFunding, authorizeFunding } from './funding'
import { signRequest } from './keys'
import {
  createBundle,
  inventory,
  saveBundle,
  unlockProtocol,
  unlockOrdinary,
  type Bundle,
} from '../unified'

const el = (id: string) => document.getElementById(id)!
const field = (id: string) => el(id) as HTMLInputElement
const text = (id: string, value: string) => {
  el(id).textContent = value
}
const token = location.hash.slice(1)
const post = (kind: string, data: object = {}) =>
  chrome.runtime.sendMessage({ kind, token, ...data })
const status = {
  unregistered: '未登记',
  active: '有效',
  pending: '待确认',
  recovering: '恢复中',
  conflict: '存在冲突',
}
const labels = {
  connect: '连接网页',
  signMessage: '签署业务消息',
  fundOrder: '签署备款交易',
  signFunding: '签署备款交易',
  signLock: '签署条件锁款',
  signRefund: '签署到期退款',
}
const note = {
  connect:
    '允许该来源查询公开身份、账户、独立退款公钥及链状态。每次签字都要单独确认，连接不会登记身份。',
  signMessage: '此签名可能授权业务或确认交易条款。请在原网页核实用途和内容，钱包只能核对摘要。',
  fundOrder:
    '本次从可用余额备款到自己的协议账户，网页会收到并提交本次签名交易，可见付款来源、金额和找零。备款手续费不退。之后仍需单独核对和确认锁款。若放弃，可在钱包资产明细中转回未锁定的备款。',
  signFunding: '仅授权备款及条款存证。签字由网页提交，备款确认后仍需单独锁款。',
  signLock:
    '本次使用签字加秘密。领取方须同时持有领取钥匙和秘密，可在你签收前领款。文件质量问题不会自动退款。到期未领须由退款方申请，只退本金，手续费不退。',
  signRefund: '仅签署原锁的退款交易，退款仍归原账户。签字不代表已广播或退款到账。',
}
function rows(list: Row[], target = 'rows') {
  for (const [name, value] of list) {
    const dt = document.createElement('dt'),
      dd = document.createElement('dd')
    dt.textContent = name
    dd.textContent = value
    el(target).append(dt, dd)
  }
}
function messageRows(list: Row[], login: boolean, detail: Row[]) {
  const visible: Row[] = []
  for (const [label, value] of list) {
    if (label === '网页提供的业务摘要' || label === '含来源与用途的消息摘要') {
      detail.push([label, value])
    } else {
      const purpose = login
        ? '登录身份验证'
        : value === 'listing'
          ? '签署挂单（listing）'
          : value === 'order'
            ? '签署订单（order）'
            : value
      visible.push([label, label === '业务用途' ? purpose : value])
    }
  }
  requireOk(detail.length === 2 && visible.some(([label]) => label === '业务用途'))
  rows(detail, 'digests')
  el('technical').hidden = false
  return visible
}
function showHome(label: string, cancel?: () => void) {
  text('home', label)
  el('home').hidden = false
  if (cancel) {
    el('home').onclick = async (e) => {
      e.preventDefault()
      await chrome.tabs.create({ url: chrome.runtime.getURL('index.html') })
      cancel()
    }
  }
}
function setupDelay() {
  const delay = field('delay')
  delay.disabled = false
  delay.oninvalid = () => el('advanced').setAttribute('open', '')
  delay.oninput = () => {
    const blocks = delay.valueAsNumber
    const days = Number((blocks / 720).toFixed(2))
    text(
      'duration',
      !delay.validity.valid
        ? '需要设置为 720 至 5040 之间的整数块'
        : blocks === 1440
          ? '默认约 2 天（1440 块）'
          : '约 ' + days + ' 天（' + blocks + ' 块）',
    )
  }
}
const mergeNotice = '检测到旧版钱包资料。请先在钱包首页合并资料，再回到原网页重新连接。'
async function snapshot() {
  const local = await inventory()
  const w = await wallet()
  requireOk(JSON.stringify(local.bundle?.protocol) === JSON.stringify(w), 'IDENTITY')
  return { local, w }
}
// 需独立专家审查。锁款四项及关联条件须逐行显示，禁止仅靠一次勾选跳过核对。
function verifyDisplay(expected: Row[], lock: boolean, technical = false) {
  const list = el(technical ? 'digests' : 'rows')
  const collapsed = technical && !(el('technical') as HTMLDetailsElement).open
  const values = Array.from(list.children)
  requireOk(values.length === expected.length * 2)
  if (lock) {
    for (const mark of ['①', '②', '③', '④']) {
      requireOk(expected.filter(([name]) => name.startsWith(mark)).length === 1)
    }
  }
  expected.forEach(([label, value], i) => {
    const dt = values[2 * i],
      dd = values[2 * i + 1]
    requireOk(
      value &&
        dt.textContent === label &&
        dd.textContent === value &&
        dt.tagName === 'DT' &&
        dd.tagName === 'DD' &&
        (collapsed || (dt.checkVisibility() && dd.checkVisibility())),
    )
  })
}
async function manage() {
  text('title', '网页授权')
  showHome('返回钱包首页')
  const { local, w } = await snapshot()
  if (!w) {
    text(
      'notice',
      local.ordinary || local.protocol
        ? mergeNotice
        : '还没有钱包。请在钱包首页创建或恢复 xChain 通用钱包。',
    )
  } else {
    text('notice', '撤销后，该站点须重新申请连接。已签字的交易不会撤回。')
    rows([
      ['网页使用的账户', address(w.keys.account)],
      ['本机退款钥匙 · 公钥哈希', keyHash(w.keys.refundPublicKey)],
      [
        '保管限制',
        '日常、备用、恢复和退款钥匙各自独立，使用同一钱包密码。请在钱包首页保存加密备份。独立领取方的私钥由领取方自行保管。',
      ],
      ['账户找回安全期', w.keys.account.delay + ' 块，仅在发起账户找回时生效。'],
    ])
  }
  for (const origin of origins) {
    if (!(await grantFor(origin))) continue
    const item = document.createElement('div'),
      button = document.createElement('button')
    item.textContent = origin
    button.textContent = '撤销授权'
    button.dataset.revoke = origin
    button.onclick = async () => {
      button.disabled = true
      if (await post('revoke', { origin })) {
        item.remove()
        text('notice', '已撤销 ' + origin + ' 的连接。已签交易仍然有效。')
      } else {
        button.disabled = false
        text('notice', '暂未撤销，请重试。')
      }
    }
    item.append(button)
    el('grants').append(item)
  }
  if (!el('grants').childElementCount) el('grants').textContent = '尚未授权网页。'
}
async function review(
  c: Context,
  bundle: Bundle,
): Promise<{
  s: Awaited<ReturnType<typeof identity>>
  rows: Row[]
  digest: string
  funding?: Awaited<ReturnType<typeof reviewFunding>>
}> {
  const w = bundle.protocol
  const s = await identity(w.keys)
  const info = { s, rows: [] as Row[], digest: '' }
  if (c.request.action === 'connect' && !('registration' in c.request.params)) return info
  checkGrant(c, s)
  if (c.request.action === 'fundOrder') {
    const funding = await reviewFunding(c, bundle, s)
    return { s, rows: funding.rows, digest: funding.digest, funding }
  }
  const review = inspect(c.request, w.keys, s.height, c.origin)
  if (c.request.action !== 'signMessage') {
    const remote = await query(
      w.keys,
      c.request,
      combinedEnabled() ? bundle.ordinary.address : undefined,
    )
    sameBranch(s, remote)
    requireOk(remote.digest === review.digest)
  }
  return { s, ...review }
}
async function alive() {
  requireOk(await post('ping'), 'EXPIRED')
}
async function stop(e: unknown) {
  const code = problem(e)
  text('notice', errors[code])
  el('form').hidden = true
  if (token) await post('fail', { code }).catch(() => {})
}
async function popup() {
  const c = (await post('read')) as Context
  requireOk(c, 'EXPIRED')
  const { request: r, origin } = c
  validateRequest(r)
  requireOk(origins.includes(origin), 'ORIGIN')
  const register = r.action === 'connect' && 'registration' in r.params
  const connect = r.action === 'connect' && !register
  const lock = r.action === 'signLock'
  const login =
    r.action === 'signMessage' && 'purpose' in r.params && r.params.purpose === 'session'
  document.body.classList.toggle('login-request', login)
  text('origin', origin)
  el('source').hidden = false
  const title = login ? '登录身份验证' : register ? '登记协议身份' : labels[r.action]
  text('title', title)
  const { local, w } = await snapshot()
  let cancelled = false
  const cancel = () => {
    cancelled = true
    void stop(new Failure('DENIED'))
  }
  if (!w && (local.ordinary || local.protocol)) {
    text('title', '请先合并旧版钱包')
    text('notice', mergeNotice)
    showHome('前往钱包首页合并', cancel)
    el('dismiss').hidden = false
    el('dismiss').onclick = cancel
    return
  }
  requireOk(w || connect, 'DENIED')
  const initial = local.bundle ? await review(c, local.bundle) : null
  let warning = register
    ? '本次将创建身份凭证并支付手续费。由网页提交，确认后再查询登记状态。'
    : note[r.action]
  const detail: Row[] = []
  let presented: Row[] = []
  if (initial) {
    const s = initial.s
    if (login) {
      const paused = !['active', 'unregistered'].includes(s.status)
      warning =
        (paused ? '当前身份暂停新业务。' : '') +
        '本次仅向上述网页验证登录身份，不支付资金，也不会签署挂单或订单。'
      el('notice').classList.toggle('login', !paused)
    }
    if (
      lock &&
      'payment' in r.params &&
      r.params.payment?.refundKey !== keyHash(s.refundPublicKey)
    ) {
      warning = '第三方退款。只有指定的外部钥匙可申请退回买家账户，本机无法自行退款。' + warning
      el('consent').append(' 我明白仅第三方可以发起退款。')
    }
    presented = [
      ['网页使用的账户', s.address],
      ['当前身份', status[s.status] + (s.did ? ' · ' + s.did : '')],
      ['网络与当前高度', 'xctest2 · 第 ' + s.height + ' 块'],
      ...(r.action === 'signMessage' ? messageRows(initial.rows, login, detail) : initial.rows),
    ]
    rows(presented)
    verifyDisplay(presented, lock)
  } else {
    warning =
      '将创建 xChain 通用钱包。收发和网页授权共用一个钱包密码，钥匙和权限各自独立。请在钱包首页保存一份加密备份。' +
      warning
    showHome('已有钱包？先回钱包首页恢复', cancel)
    text('password-label', '设置钱包密码（至少 12 个字符）')
    field('password').autocomplete = 'new-password'
    field('repeat').required = true
    setupDelay()
    el('creation').hidden = false
  }
  text('notice', warning)
  el('consent').hidden = !lock
  field('rights').required = lock
  const approve = !w
    ? '创建并连接'
    : connect
      ? '允许连接'
      : register
        ? '确认登记并签字'
        : login
          ? '确认登录'
          : initial?.funding
            ? '确认备款'
            : '确认签字'
  text('approve', approve)
  el('reject').onclick = cancel
  el('form').hidden = false
  const timer = setInterval(() => {
    void alive().catch(() => window.close())
  }, 10000)
  window.addEventListener(
    'pagehide',
    () => {
      cancelled = true
      clearInterval(timer)
    },
    { once: true },
  )
  function verifyConsent() {
    requireOk(!cancelled && Date.now() < c.ends, 'EXPIRED')
    for (const [id, expected] of Object.entries({ origin, title, notice: warning, approve })) {
      requireOk(el(id).checkVisibility() && el(id).textContent === expected)
    }
    verifyDisplay(presented, lock)
    if (detail.length) {
      requireOk(el('technical').checkVisibility())
      verifyDisplay(detail, false, true)
    }
    if (lock) requireOk(field('rights').checked && field('rights').checkVisibility(), 'DENIED')
  }
  let pending = false
  el('form').onsubmit = async (e) => {
    e.preventDefault()
    if (pending) return
    pending = true
    field('approve').disabled = true
    const delay = field('delay').valueAsNumber
    field('delay').disabled = true
    text('error', '')
    let seed: Uint8Array | undefined, ordinary: Uint8Array | undefined
    let pass = field('password').value,
      repeat = field('repeat').value
    field('password').value = field('repeat').value = ''
    try {
      verifyConsent()
      await alive()
      let bundle: Bundle
      try {
        if (!local.bundle) {
          bundle = await createBundle(pass, repeat, delay)
        } else {
          bundle = local.bundle
          if (initial?.funding) {
            ordinary = await unlockOrdinary(bundle, pass)
            if (initial.funding.daily) seed = await unlockProtocol(bundle, pass, false)
          } else seed = await unlockProtocol(bundle, pass, r.action === 'signRefund')
        }
      } catch (err) {
        if (err instanceof Failure) throw err
        text(
          'error',
          w ? '钱包密码错误或账户已损坏，请重试。' : '钱包密码须至少 12 个字符，且两次输入一致。',
        )
        field('password').focus()
        return
      } finally {
        pass = repeat = ''
      }
      const approveRequest = async () => {
        const use = bundle.protocol
        const reviewed = await review(c, bundle)
        if (initial) {
          sameBranch(initial.s, reviewed.s)
          requireOk(
            initial.s.did === reviewed.s.did &&
              initial.s.status === reviewed.s.status &&
              initial.s.address === reviewed.s.address,
            'IDENTITY',
          )
          requireOk(reviewed.digest === initial.digest)
        }
        await alive()
        if (local.bundle) {
          const current = await snapshot()
          requireOk(
            current.local.bundle?.proof === local.bundle.proof &&
              JSON.stringify(current.w) === JSON.stringify(w),
            'IDENTITY',
          )
        } else {
          await saveBundle(bundle, local, verifyConsent)
        }
        verifyConsent()
        const result = connect
          ? combinedEnabled()
            ? { ...reviewed.s, walletFunding: true }
            : reviewed.s
          : reviewed.funding
            ? await authorizeFunding(reviewed.funding, ordinary!, seed, verifyConsent)
            : signRequest(seed!, r, use.keys, reviewed.s.height, origin, reviewed.digest)
        verifyConsent()
        await post('approve', { result, proof: bundle.proof })
      }
      if (initial?.funding || lock) await navigator.locks.request('xchain-payment', approveRequest)
      else await approveRequest()
    } catch (err) {
      await stop(err)
    } finally {
      seed?.fill(0)
      ordinary?.fill(0)
      pending = false
      field('approve').disabled = false
      field('delay').disabled = !!w
    }
  }
}
text(
  'mode',
  (__FOLLOWER__ ? '团队测试链 · 本机跟随节点' : __LAB__ ? '本机隔离链' : '团队测试网') +
    ' · xctest2',
)
void (token ? popup() : manage()).catch(stop)
