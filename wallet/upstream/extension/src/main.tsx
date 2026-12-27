import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowDownLeft,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronRight,
  Clock3,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileKey2,
  History,
  KeyRound,
  LockKeyhole,
  Maximize2,
  RefreshCw,
  Server,
  Settings,
  ShieldCheck,
  WifiOff,
  ScanLine,
  Info,
  ArrowDownToLine,
} from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { Mark, Emblem } from './brand'
import { pack, unpack, type Vault } from './vault'
import { address as identityAddress } from './protocol/check'
import {
  changePassword,
  createBundle,
  downloadBundle,
  inventory,
  migrateBundle,
  openBundle,
  unlockOrdinary,
  unlockProtocol,
  readBackup,
  saveBundle,
  type Bundle,
  type Inventory,
} from './unified'
import { blocksSpending, money, toUnits, journal, reconcile, transmit, Rejected } from './api'
import type { Quote } from './core'
import { signSpend } from './spend'
import {
  combinedEnabled,
  walletBalance,
  hasAccountInput,
  transferQuote,
  type Portfolio,
} from './portfolio'

import './app.css'

type Page =
  | 'load'
  | 'start'
  | 'create'
  | 'recover'
  | 'migrate'
  | 'backup'
  | 'unlock'
  | 'home'
  | 'receive'
  | 'send'
  | 'verify'
  | 'settings'
  | 'password'
  | 'history'
  | 'details'
  | 'connection'
  | 'receipt'
const labels: Partial<Record<Page, string>> = {
  create: '创建钱包',
  recover: '恢复钱包',
  migrate: '升级为通用钱包',
  backup: '备份钱包',
  unlock: '解锁钱包',
  receive: '收款',
  send: '转账',
  verify: '确认转账',
  settings: '设置',
  password: '修改钱包密码',
  history: '交易记录',
  details: '交易详情',
  connection: '网络信息',
  receipt: '交易状态',
}
const states = { pending: '待确认', confirmed: '已确认', detached: '区块已撤回', unknown: '待核查' }
const err = (e: unknown) => (e instanceof Error ? e.message : '操作未完成，请重试')
const shorten = (s: string, n = 7) => s.slice(0, n) + '…' + s.slice(-6)
const date = (t: number | null) =>
  t
    ? new Date(t * 1000).toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
    : '时间未知'
const link = (url: string) => chrome.tabs.create({ url })
function Password({
  label,
  name,
  hint,
  autoComplete = 'off',
}: {
  label: string
  name: string
  hint: string
  autoComplete?: string
}) {
  const [show, toggle] = useState(false)
  return (
    <label>
      {label}
      <span className="pass">
        <input
          required
          name={name}
          aria-label={label}
          type={show ? 'text' : 'password'}
          autoComplete={autoComplete}
          maxLength={512}
          placeholder={hint}
          spellCheck={false}
        />
        <button
          type="button"
          className="icon"
          aria-label={show ? '隐藏内容' : '显示内容'}
          onClick={() => toggle(!show)}
        >
          {show ? <EyeOff /> : <Eye />}
        </button>
      </span>
    </label>
  )
}
function NewPassword({ reset = false }: { reset?: boolean }) {
  const label = reset ? '新钱包密码' : '钱包密码'
  return (
    <>
      <Password label={label} name="pass" hint="至少 12 个字符" autoComplete="new-password" />
      <Password
        label={'确认' + label}
        name="repeat"
        hint={'再次输入' + label}
        autoComplete="new-password"
      />
    </>
  )
}

const defaultDelay = 1440
function duration(blocks: number) {
  return blocks + ' 块，约 ' + Number((blocks / 720).toFixed(2)) + ' 天'
}
function SafetyPeriod() {
  const [delay, setDelay] = useState(String(defaultDelay))
  const blocks = Number(delay)
  const valid = Number.isSafeInteger(blocks) && blocks >= 720 && blocks <= 5040
  return (
    <div className="period">
      <b>账户找回安全期</b>
      <span>{valid ? duration(blocks) : '请输入 720 到 5040 之间的整数'}</span>
      <small>仅在发起账户找回时生效，不影响收发、登录或从备份恢复。</small>
      <details>
        <summary>高级设置</summary>
        <label>
          安全期区块数
          <input
            type="number"
            name="delay"
            min={720}
            max={5040}
            step={1}
            required
            value={delay}
            onChange={(e) => setDelay(e.target.value)}
            onInvalid={(e) => (e.currentTarget.closest('details')!.open = true)}
          />
          <small>
            默认 1440 块，约 2 天。可选 720 到 5040
            块，实际时间取决于出块速度。此项会影响身份地址，创建后无法在此修改。
          </small>
        </label>
      </details>
    </div>
  )
}

function Addresses({ ordinary, protocol }: Pick<Inventory, 'ordinary' | 'protocol'>) {
  return (
    <div className="panel">
      {ordinary && (
        <>
          <span>普通收款地址</span>
          <code>{ordinary.address}</code>
        </>
      )}
      {protocol && (
        <>
          <span>协议身份地址 · 网页与订单</span>
          <code>{identityAddress(protocol.keys.account)}</code>
          <small>
            账户找回安全期为 {duration(protocol.keys.account.delay)}，仅在发起找回时生效。
          </small>
        </>
      )}
    </div>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="row">
      <span>{label}</span>
      <strong>{children}</strong>
    </div>
  )
}
function CopyButton({ value, text }: { value: string; text?: string }) {
  const [state, set] = useState('')
  return (
    <button
      type="button"
      className={text ? 'btn second' : 'icon'}
      title={state || '复制'}
      aria-label={state || text || '复制'}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value)
          set('已复制')
        } catch {
          set('请手动复制')
        }
        setTimeout(() => set(''), 1700)
      }}
    >
      {state === '已复制' ? <Check /> : <Copy />}
      {text && (state || text)}
    </button>
  )
}
function Notice({ children, warning = false }: { children: ReactNode; warning?: boolean }) {
  return (
    <div className={warning ? 'notice warn' : 'notice'}>
      <Info />
      {children}
    </div>
  )
}
function App() {
  const [page, show] = useState<Page>('load'),
    [source, store] = useState<Inventory>({}),
    [fileBackup, setFileBackup] = useState<Bundle | Vault>(),
    [reading, setReading] = useState(false),
    [ordinaryMode, chooseOrdinary] = useState<'import' | 'new'>()
  const bundle = source.bundle
  const selectedLegacy = fileBackup?.format === 'xchain-rc2-encrypted-v1' ? fileBackup : undefined
  const pendingProof = useRef<string | undefined>(undefined)
  const selection = useRef(0)
  const current = useRef<Uint8Array | null>(null),
    generation = useRef(0),
    revision = useRef(0),
    activity = useRef(Date.now())
  const [snap, update] = useState<Portfolio>(),
    [issue, setIssue] = useState(''),
    [hold, block] = useState(false)
  const [busy, working] = useState(false),
    running = useRef(false),
    [error, fail] = useState(''),
    [hint, notify] = useState('')
  const [draft, setDraft] = useState<Quote>(),
    [target, setTarget] = useState(''),
    [amount, setAmount] = useState('')
  const [selected, select] = useState(''),
    [recent, setRecent] = useState(true),
    [masked, mask] = useState(false)
  const [receipt, setReceipt] = useState({ txid: '', ok: false }),
    [syncing, sync] = useState(false)
  const [fault, fatal] = useState(false)
  const [recoverable, mark] = useState('')
  const [manualCopy, setManualCopy] = useState(false)
  useEffect(() => {
    if (error || hint)
      document
        .querySelector('main [role="alert"], main [role="status"]')
        ?.scrollIntoView({ block: 'nearest' })
  }, [error, hint])
  const address = bundle?.ordinary.address || ''
  const account = bundle?.protocol.keys.account
  const [releaseId, selectRelease] = useState('')
  const dailyRequired = !!(draft && account && hasAccountInput(draft, address, account))
  const readFunds = () => walletBalance(address, account!)
  const locked = () => !current.current
  const guard = (id: number) => {
    if (id !== generation.current) throw Error('钱包已锁定')
  }
  function go(next: Page) {
    fail('')
    notify('')
    setManualCopy(false)
    resetSelection()
    chooseOrdinary(undefined)
    show(next)
    if (next !== 'verify') {
      setDraft(undefined)
      selectRelease('')
    }
  }
  function resetSelection() {
    selection.current++
    setFileBackup(undefined)
    setReading(false)
  }
  async function selectBackup(input: HTMLInputElement) {
    resetSelection()
    fail('')
    const token = selection.current
    const file = input.files?.[0]
    if (!file) return
    setReading(true)
    try {
      const value = await readBackup(file)
      if (token !== selection.current) return
      if (page === 'migrate' && value.format === 'xchain-unified-v2')
        throw Error(
          '请选择旧版普通钱包备份。通用备份请在新的浏览器个人资料中恢复，以免覆盖当前身份。',
        )
      setFileBackup(value)
    } catch (e) {
      if (token === selection.current) {
        input.value = ''
        fail(err(e))
      }
    } finally {
      if (token === selection.current) setReading(false)
    }
  }
  async function openFaucet() {
    if (!__FAUCET__) return
    if (__LAB__) return link(__FAUCET__ + '/#' + address)
    const id = generation.current
    try {
      await navigator.clipboard.writeText(address)
    } catch {
      // Never assume the clipboard contains an address after a failed copy.
      if (id === generation.current) {
        go('receive')
        setManualCopy(true)
      }
      return
    }
    if (id === generation.current) await link(__FAUCET__)
  }
  function lock() {
    generation.current++
    revision.current++
    current.current?.fill(0)
    current.current = null
    update(undefined)
    setIssue('')
    block(false)
    sync(false)
    mark('')
    select('')
    setTarget('')
    setAmount('')
    setReceipt({ txid: '', ok: false })
    mask(false)
    go('unlock')
  }
  useEffect(() => {
    // Discard only the obsolete encrypted credential without reading its contents.
    void chrome.storage.local.remove('access').catch(() => {})
    inventory()
      .then((found) => {
        store(found)
        go(found.bundle ? 'unlock' : found.ordinary || found.protocol ? 'migrate' : 'start')
      })
      .catch(() => {
        fatal(true)
        fail('无法读取本机钱包，请保留现有数据，在新浏览器配置中使用加密备份恢复。')
      })
    const watch = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== 'local') return
      if (changes.lockedAt && (current.current || running.current)) lock()
      // Ignore one atomic write from this window. A change in another window
      // must also invalidate a transfer or export currently in progress.
      const own =
        pendingProof.current && changes.unifiedWallet?.newValue?.proof === pendingProof.current
      if (own) pendingProof.current = undefined
      if (
        changes.vault ||
        changes.protocolWallet ||
        ((changes.unifiedWallet || changes.unifiedEpoch) && !own)
      ) {
        lock()
        location.reload()
      }
    }
    chrome.storage.onChanged.addListener(watch)
    const check = () => {
      if (current.current && Date.now() - activity.current >= 300000) lock()
    }
    const active = (e: Event) => {
      if (e.isTrusted) {
        check()
        activity.current = Date.now()
      }
    }
    const id = setInterval(check, 1000)
    window.addEventListener('pointerdown', active, true)
    window.addEventListener('keydown', active, true)
    window.addEventListener('pagehide', lock)
    document.addEventListener('visibilitychange', check)
    return () => {
      clearInterval(id)
      chrome.storage.onChanged.removeListener(watch)
      window.removeEventListener('pointerdown', active, true)
      window.removeEventListener('keydown', active, true)
      window.removeEventListener('pagehide', lock)
      document.removeEventListener('visibilitychange', check)
    }
  }, [])
  async function run(fn: (id: number) => Promise<void>) {
    if (running.current) return
    running.current = true
    working(true)
    fail('')
    notify('')
    const id = generation.current
    try {
      await fn(id)
    } catch (e) {
      if (id === generation.current) fail(err(e))
    } finally {
      running.current = false
      working(false)
    }
  }
  // 本机密码、备份与签名权限需独立专家审查。仅普通转账钥匙留在已解锁的页面。
  async function enter(next: Bundle, pass: string, id: number, save: boolean) {
    guard(id)
    const seed = save ? await openBundle(next, pass) : await unlockOrdinary(next, pass)
    try {
      guard(id)
      if (save) {
        try {
          await saveBundle(next, source, () => {
            guard(id)
            pendingProof.current = next.proof
          })
        } catch (error) {
          pendingProof.current = undefined
          throw error
        }
        if (id !== generation.current) {
          // Lock landed while the storage write was finishing. Re-read the committed version locked.
          location.reload()
          throw Error('钱包已锁定')
        }
      }
      activity.current = Date.now()
      current.current?.fill(0)
      current.current = seed
      store({ bundle: next })
      go(save ? 'backup' : 'home')
    } finally {
      if (current.current !== seed) seed.fill(0)
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget,
      data = new FormData(form),
      val = (k: string) => String(data.get(k) || '')
    const pass = val('pass')
    const repeat = val('repeat')
    const delay = source.protocol?.keys.account.delay ?? Number(val('delay'))
    await run(async (id) => {
      if (page === 'create') {
        await enter(await createBundle(pass, repeat, delay), pass, id, true)
      } else if (page === 'unlock') {
        await enter(bundle!, pass, id, false)
      } else if (page === 'recover' && fileBackup?.format === 'xchain-unified-v2') {
        await enter(fileBackup, pass, id, true)
        notify('已恢复普通收款地址与协议身份。网页需要重新授权，链上记录将在联网后同步。')
      } else if (page === 'migrate' || page === 'recover') {
        if (page === 'recover' && !selectedLegacy) throw Error('请先选择加密备份')
        if (source.protocol && !source.ordinary && ordinaryMode !== 'new' && !selectedLegacy)
          throw Error('请先导入原普通钱包备份，或选择创建新收款地址')
        const old = selectedLegacy ? { ...source, ordinary: selectedLegacy } : source
        if ((!old.ordinary || !old.protocol) && !data.has('ack'))
          throw Error('请先确认需要补建的资料')
        const next = await migrateBundle(
          old,
          val('oldOrdinary'),
          val('oldProtocol'),
          pass,
          repeat,
          delay,
        )
        await enter(next, pass, id, true)
        notify('已保留原钥匙。请核对地址并保存通用备份，网页需要重新授权。')
      } else if (page === 'password') {
        if (pass === val('old')) throw Error('请输入不同的新钱包密码')
        await enter(await changePassword(bundle!, val('old'), pass, repeat), pass, id, true)
        notify('钱包密码已更新，原地址和订单权限不变。网页需要重新授权，请重新备份。')
      } else if (page === 'backup') {
        await downloadBundle(bundle!, pass, () => guard(id))
        guard(id)
        notify('已请求下载。请在浏览器里确认文件已保存，并将文件和钱包密码分开保管。')
      } else if (page === 'send') {
        const amountUnits = toUnits(amount)
        const fresh = await readFunds()
        guard(id)
        if (await reconcile(fresh)) throw Error('上一笔转账仍在核对中，请稍后查看记录')
        guard(id)
        update(fresh)
        const q = transferQuote(fresh, account!, target.trim(), amountUnits)
        setDraft(q)
        go('verify')
      }
    })
    if (form.isConnected && page !== 'send')
      form.querySelectorAll<HTMLInputElement>('.pass input').forEach((e) => (e.value = ''))
  }
  async function refresh() {
    if (!address || locked()) return
    const n = ++revision.current
    sync(true)
    try {
      const fresh = await readFunds()
      if (n !== revision.current) return
      const waiting = await reconcile(fresh)
      const record = waiting ? await journal() : undefined
      if (n !== revision.current) return
      mark(record?.txid || '')
      block(waiting)
      update(fresh)
      setIssue('')
    } catch (e) {
      if (n !== revision.current) return
      setIssue(err(e))
    } finally {
      if (n === revision.current) sync(false)
    }
  }
  useEffect(() => {
    if (
      !address ||
      !['backup', 'home', 'history', 'details', 'send', 'receipt', 'connection'].includes(page)
    )
      return
    let stopped = false,
      timer: number
    async function tick(first = false) {
      if (first || !document.hidden) await refresh()
      if (!stopped) timer = window.setTimeout(tick, 6500)
    }
    tick(true)
    return () => {
      stopped = true
      clearTimeout(timer)
      revision.current++
      sync(false)
    }
  }, [page, address])
  async function release(txid: string) {
    await run(async (id) => {
      const fresh = await readFunds()
      if (await reconcile(fresh)) throw Error('上一笔交易尚未核清')
      guard(id)
      const q = transferQuote(fresh, account!, address, 0, txid)
      update(fresh)
      selectRelease(txid)
      setDraft(q)
      go('verify')
    })
  }
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    let password = String(new FormData(form).get('approval') || '')
    form.reset()
    if (!draft) return
    await run(async (id) => {
      await navigator.locks.request('xchain-payment', async () => {
        try {
          if (await journal()) throw Error('前一笔交易尚未核清，请先返回首页刷新')
          const s = await readFunds()
          guard(id)
          if (s.history.some(blocksSpending)) throw Error('上一笔转出仍在核对，请刷新')
          const same = transferQuote(s, account!, draft.to, draft.amount, releaseId)
          if (JSON.stringify(same) !== JSON.stringify(draft))
            throw Error('可用资金或手续费发生变化，请重新核对')
          let daily: Uint8Array | undefined
          let tx: ReturnType<typeof signSpend>
          try {
            if (dailyRequired) daily = await unlockProtocol(bundle!, password, false)
            guard(id)
            tx = signSpend(current.current!, daily, draft)
          } finally {
            daily?.fill(0)
            password = ''
          }
          await transmit('preflight', tx)
          guard(id)
          const sending = await pack(
            current.current!,
            {
              txid: tx.txid,
              to: draft.to,
              amount: draft.amount,
              fee: draft.fee,
              time: Math.floor(Date.now() / 1000),
            },
            tx.raw,
          )
          guard(id)
          await chrome.storage.local.set({ sending })
          if (id !== generation.current) {
            await chrome.storage.local.remove('sending')
            return
          }
          let ok = false
          try {
            await transmit('broadcast', tx)
            ok = true
          } catch (e) {
            if (e instanceof Rejected) {
              await chrome.storage.local.remove('sending')
              throw e
            }
          }
          guard(id)
          block(true)
          setReceipt({ txid: tx.txid, ok })
          setTarget('')
          setAmount('')
          go('receipt')
        } catch (e) {
          if (id === generation.current) go(releaseId ? 'home' : 'send')
          throw e
        }
      })
    })
  }
  async function resumePayment() {
    await run(async (id) =>
      navigator.locks.request('xchain-payment', async () => {
        const record = await journal()
        if (!record || record.txid !== selected) throw Error('交易记录已更新，请刷新')
        const s = await readFunds()
        guard(id)
        if (s.history.some((e) => e.txid === selected && e.state !== 'unknown'))
          throw Error('已查到这笔交易，不需要重新提交')
        const tx = await unpack(current.current!, record)
        guard(id)
        await transmit('preflight', tx)
        guard(id)
        let ok = false
        try {
          await transmit('broadcast', tx)
          ok = true
        } catch {
          /* keep the exact signed bytes */
        }
        guard(id)
        setReceipt({ txid: record.txid, ok })
        go('receipt')
      }),
    )
  }
  const back =
    page === 'create' || page === 'recover'
      ? 'start'
      : page === 'password'
        ? 'settings'
        : page === 'details'
          ? recent
            ? 'home'
            : 'history'
          : page === 'verify' && !releaseId
            ? 'send'
            : 'home'
  const topLevel = ['load', 'start', 'migrate', 'unlock', 'home', 'receipt', 'backup'].includes(
    page,
  )
  const online = !!snap && !issue
  const focused = snap?.history.find((e) => e.txid === selected)
  const received = snap?.history.find((e) => e.txid === receipt.txid)
  const total = snap?.available ?? 0
  const reserved = snap?.reserved.reduce((n, c) => n + c.amount, 0) ?? 0
  const recordLabel = (kind?: 'release' | 'funding') =>
    kind === 'funding' ? '订单备款' : kind === 'release' ? '转回备款' : ''
  const activityList = (small: boolean) => {
    const entries = (snap?.history || []).slice(0, small ? 3 : undefined)
    return entries.length ? (
      entries.map((e) => (
        <button
          type="button"
          className="entry"
          key={e.txid}
          onClick={() => {
            select(e.txid)
            setRecent(small)
            go('details')
          }}
        >
          <i className={e.delta > 0 ? 'in' : ''}>
            {e.delta > 0 ? <ArrowDownLeft /> : <ArrowUpRight />}
          </i>
          <span>
            <b>{recordLabel(e.kind) || (e.delta > 0 ? '收款' : '转账 · 含手续费')}</b>
            <small>{date(e.time)}</small>
          </span>
          <span className="align">
            <b className={e.delta > 0 ? 'plus' : ''}>
              {masked ? '••••' : (e.delta > 0 ? '+' : '') + money(e.delta)}
            </b>
            <small className={e.state === 'confirmed' ? '' : 'amber'}>
              {e.superseded ? '原交易已被替代' : states[e.state]}
              {e.state === 'confirmed' ? ' · ' + e.confirmations + ' 次' : ''}
            </small>
          </span>
        </button>
      ))
    ) : (
      <div className="empty">
        <History />
        {!snap ? (issue ? '暂时无法读取记录' : '正在同步交易记录…') : '暂无交易记录'}
      </div>
    )
  }
  const backupField = (
    <label>
      {page === 'migrate' ? '旧版普通钱包加密备份' : '加密备份文件'}
      <input
        required
        type="file"
        name="file"
        accept=".json,application/json"
        disabled={busy}
        onChange={(event) => void selectBackup(event.currentTarget)}
      />
      {reading && <small role="status">正在检查文件格式…</small>}
    </label>
  )
  function upgradeFields() {
    const { ordinary, protocol } = source
    const hasOrdinary = ordinary ?? selectedLegacy
    return (
      <>
        {page === 'migrate' && (
          <>
            <h2>升级为通用钱包</h2>
            <p>用一个钱包密码管理收发、网页授权和订单。请先核对本机资料。</p>
          </>
        )}
        <Addresses ordinary={hasOrdinary} protocol={protocol} />
        {protocol && !ordinary && (
          <fieldset className="choices" disabled={busy}>
            <legend>本机只有旧版协议身份</legend>
            <label>
              <input
                type="radio"
                name="ordinaryMode"
                value="import"
                required
                checked={ordinaryMode === 'import'}
                onChange={() => {
                  resetSelection()
                  chooseOrdinary('import')
                  fail('')
                }}
              />
              导入已有的普通钱包备份
            </label>
            <label>
              <input
                type="radio"
                name="ordinaryMode"
                value="new"
                checked={ordinaryMode === 'new'}
                onChange={() => {
                  resetSelection()
                  chooseOrdinary('new')
                  fail('')
                }}
              />
              创建新的普通收款地址
            </label>
            {ordinaryMode === 'import' && backupField}
          </fieldset>
        )}
        {!protocol && (
          <>
            <Notice warning>
              旧版普通钱包仅含收款钥匙。若以前用过网页身份，请回到保存该身份的浏览器个人资料中升级，才能保留原身份和订单权限。
            </Notice>
            <SafetyPeriod />
            <label className="consent">
              <input type="checkbox" name="ack" required />
              我确认新建协议身份，保留原普通收款地址。
            </label>
          </>
        )}
        {ordinaryMode === 'new' && (
          <label className="consent">
            <input type="checkbox" name="ack" required />
            我确认保留原协议身份及订单权限，另建普通收款地址。原普通地址的余额不会转入新地址。
          </label>
        )}
        {(!!hasOrdinary || ordinaryMode === 'new') && (
          <>
            {hasOrdinary && (
              <Password
                label="旧版普通收款的钱包密码"
                name="oldOrdinary"
                hint="用于验证原收款地址"
              />
            )}
            {protocol && (
              <Password
                label="旧版网页身份的钱包密码"
                name="oldProtocol"
                hint="用于验证原网页身份和订单权限"
              />
            )}
            <div className="divider">设置统一的钱包密码</div>
            <NewPassword reset />
            <small>
              原有钥匙和权限保持独立。旧版加密资料和旧备份仍可用原钱包密码解锁。升级后请保存通用备份，网页需要重新授权。
            </small>
            <button className="btn" disabled={busy || reading}>
              {busy ? '正在验证和加密…' : page === 'recover' ? '恢复并升级' : '确认升级'}
            </button>
          </>
        )}
      </>
    )
  }
  function walletPage() {
    switch (page) {
      case 'load':
        return <p>{!fault && '正在读取本机钱包…'}</p>
      case 'start':
        return (
          <div className="welcome center">
            <Emblem />
            <h1>xChain 通用钱包</h1>
            <p>
              同一个钱包收发测试币、登录网页和处理订单。
              <br />
              私钥留在本机，每笔签名由你确认。
            </p>
            <button className="btn" onClick={() => go('create')}>
              创建钱包
              <ArrowRight />
            </button>
            <button className="btn second" onClick={() => go('recover')}>
              <FileKey2 />
              恢复钱包
            </button>
            <small>仅供内部测试，请勿转入真实资产</small>
          </div>
        )
      case 'create':
        return (
          <form onSubmit={submit}>
            <p>收发、网页授权与加密备份共用一个钱包密码。普通收款和协议身份使用独立钥匙。</p>
            <NewPassword />
            <SafetyPeriod />
            <Notice warning>请妥善保管钱包密码。账户找回无法重置钱包密码。</Notice>
            <button className="btn" disabled={busy}>
              {busy ? '正在创建…' : '创建并加密'}
              <ArrowRight />
            </button>
          </form>
        )
      case 'migrate':
        return (
          <form className="upgrade" onSubmit={submit}>
            {upgradeFields()}
          </form>
        )
      case 'recover':
        return (
          <form className="upgrade" onSubmit={submit}>
            <p>选择通用钱包或旧版普通钱包的加密备份。文件只在本机读取。</p>
            {backupField}
            {fileBackup?.format === 'xchain-unified-v2' && (
              <>
                <small>以下为备份中的地址，输入钱包密码后验证。</small>
                <Addresses ordinary={fileBackup.ordinary} protocol={fileBackup.protocol} />
                <Password label="钱包密码" name="pass" hint="输入备份时使用的钱包密码" />
                <Notice>
                  恢复原普通收款地址、协议身份和本机订单钥匙。网页需要重新授权。独立领取方仍自行保管私钥。
                </Notice>
                <button className="btn" disabled={busy || reading}>
                  {busy ? '正在核验备份…' : '恢复钱包'}
                  <ArrowRight />
                </button>
              </>
            )}
            {selectedLegacy && upgradeFields()}
          </form>
        )
      case 'unlock':
        return (
          <form onSubmit={submit} className="unlock">
            <Emblem />
            <h2>欢迎回来</h2>
            <div className="mono">{shorten(address, 15)}</div>
            <Password label="钱包密码" name="pass" hint="输入钱包密码" />
            <button className="btn" disabled={busy}>
              <LockKeyhole />
              解锁
            </button>
            <small>关闭钱包页面或闲置 5 分钟后自动锁定</small>
          </form>
        )
      case 'backup':
        return (
          <form className="upgrade" onSubmit={submit}>
            <h2>保存通用钱包备份</h2>
            <p>
              一份加密文件保管普通收款、协议日常、备用、恢复和退款钥匙。独立领取方的私钥由对方保管，不在备份中。
            </p>
            <Addresses ordinary={bundle!.ordinary} protocol={bundle!.protocol} />
            <Password label="钱包密码" name="pass" hint="输入钱包密码以确认下载" />
            <small>请分开保存备份和钱包密码。旧版加密资料和旧备份仍可用原钱包密码解锁。</small>
            <button className="btn" disabled={busy}>
              <Download />
              {busy ? '正在核验…' : '下载加密备份'}
            </button>
            <button type="button" disabled={busy} className="text" onClick={() => go('home')}>
              进入钱包
              <ArrowRight />
            </button>
          </form>
        )
      case 'connection':
        return (
          <div className="stack">
            <div className="panel">
              <Server />
              <b>
                {__FOLLOWER__
                  ? '团队测试链 · 本机跟随节点'
                  : __LAB__
                    ? '本地隔离节点'
                    : '团队钱包接口'}
              </b>
              <code>{__API__}</code>
              <Field label="同步状态">
                {online ? '已同步 · ' + snap?.height : syncing ? '正在同步…' : '待刷新'}
              </Field>
            </div>
            <Notice>
              解锁后自动同步，无需配置。钱包密码只在本机使用。
              {__LAB__ || __FOLLOWER__
                ? '请保持本地测试服务运行。'
                : '领取测试币时，请在领取页使用独立密码。'}
            </Notice>
            {issue && <Notice warning>{issue}</Notice>}
            <button className="btn" disabled={syncing} onClick={refresh}>
              <RefreshCw />
              {syncing ? '正在同步…' : issue ? '重试刷新' : '刷新'}
            </button>
          </div>
        )
      case 'home':
        return (
          <>
            <div className="account">
              <i className="avatar">
                <Mark size={21} />
              </i>
              <span>
                <b>普通收款地址</b>
                <span className="mono">{shorten(address, 14)}</span>
              </span>
              <CopyButton value={address} />
              <button
                className={'icon last ' + (syncing ? 'rot' : '')}
                title="刷新"
                aria-label="刷新"
                disabled={syncing}
                onClick={refresh}
              >
                <RefreshCw />
              </button>
            </div>
            <section className="balance">
              <div className="cap">
                {combinedEnabled() ? '可用余额' : '普通收款可用余额'}{' '}
                <button className="icon" aria-label="隐藏或显示余额" onClick={() => mask(!masked)}>
                  {masked ? <EyeOff /> : <Eye />}
                </button>
              </div>
              <div className={'amount ' + (snap && money(total).length > 10 ? 'long' : '')}>
                <strong>{masked ? '••••' : !snap ? '—' : money(total)}</strong>
                <span>测试币</span>
              </div>
              <div className="breakdown">
                {(
                  [
                    ['已备款', reserved],
                    ['订单锁定', snap?.locked],
                    ['待确认', snap?.pending],
                  ] as const
                ).map(([k, v]) => (
                  <span key={k}>
                    {k}
                    <b>{masked ? '••••' : !snap ? '—' : money(v!)}</b>
                  </span>
                ))}
              </div>
            </section>
            <nav>
              <button
                className="btn"
                disabled={!online || hold || !snap?.available}
                onClick={() => go('send')}
              >
                <ArrowUpRight />
                转账
              </button>
              <button className="btn second" onClick={() => go('receive')}>
                <ScanLine />
                收款
              </button>
            </nav>
            <button
              className="menu identity"
              aria-label="网页授权"
              onClick={() => link(chrome.runtime.getURL('protocol.html'))}
            >
              <ShieldCheck />
              <span>
                网页授权
                <small>
                  协议身份地址 · {shorten(identityAddress(bundle!.protocol.keys.account), 13)}
                </small>
              </span>
              <ChevronRight />
            </button>
            {!!snap?.submitting && (
              <Notice warning>
                已签备款正在核对，已暂留{masked ? '相应资金' : money(snap.submitting) + ' 测试币'}
                。请先回到原订单续办，勿取消订单或重复付款。若原单已关闭，请保留本机资料，核对原交易。
              </Notice>
            )}
            <details className="funds">
              <summary>资产明细</summary>
              <small>
                {combinedEnabled()
                  ? '可用余额包含普通收款和已确认的应用收入。备款、锁款、待确认和未成熟资金暂不可用。'
                  : '当前仅查询普通收款地址。合并余额请使用本机钱包服务。'}
              </small>
              {snap && !masked && (
                <>
                  <Field label="未成熟">{money(snap.immature)} 测试币</Field>
                  {snap.reserved.map((c) => (
                    <div className="panel" key={c.txid}>
                      <Field label="订单备款">{money(c.amount)} 测试币</Field>
                      <code>{c.txid}</code>
                      <small>
                        可回到原订单继续锁款。若决定放弃，转回后原备款将无法再锁款，需付网络手续费。
                      </small>
                      <button
                        type="button"
                        className="btn second"
                        disabled={busy || !online || hold}
                        onClick={() => release(c.txid)}
                      >
                        转回这笔备款
                      </button>
                    </div>
                  ))}
                </>
              )}
            </details>
            {!online ? (
              <button className="message" disabled={syncing} onClick={refresh}>
                {syncing ? <RefreshCw className="rot" /> : <WifiOff />}
                <span>
                  {syncing ? '正在同步账目…' : issue || '等待同步'}
                  {issue && snap ? '。当前为上次同步数据' : ''}
                  {!syncing && ' · 重试刷新'}
                </span>
                <ChevronRight />
              </button>
            ) : !__FAUCET__ ? null : (
              <>
                <button className="message good" onClick={openFaucet}>
                  <ArrowDownToLine />
                  <span>领取测试币</span>
                  <ExternalLink />
                </button>
                {!__LAB__ && (
                  <small>点击会先复制收款地址。请用领取页独立密码登录，再粘贴并核对地址。</small>
                )}
              </>
            )}
            {hold && <Notice warning>上一笔转账尚未确认，请查看原交易，勿重复付款。</Notice>}
            <div className="subhead">
              <b>最近交易</b>
              <button className="text" onClick={() => go('history')}>
                全部记录
                <ChevronRight />
              </button>
            </div>
            {activityList(true)}
          </>
        )
      case 'receive':
        return (
          <div className="stack center">
            <b>普通收款地址</b>
            <p>
              {__LAB__ ? '本机隔离链 · 与团队余额不互通' : '仅接收团队 xctest2 网络的原生测试币'}
            </p>
            <div className="qr">
              <QRCodeSVG size={166} value={address} level="M" />
            </div>
            <code className="address">{address}</code>
            <CopyButton text="复制地址" value={address} />
            {!!__FAUCET__ && !__LAB__ && (
              <small>
                {manualCopy ? '自动复制失败，请手动复制上方地址。' : '点击领取会先复制收款地址。'}
                请用领取页独立密码登录，再粘贴并核对地址。
              </small>
            )}
            {!!__FAUCET__ && (
              <button className="text" onClick={manualCopy ? () => link(__FAUCET__) : openFaucet}>
                领取测试币
                <ExternalLink />
              </button>
            )}
          </div>
        )
      case 'send':
        return (
          <form onSubmit={submit}>
            <label>
              收款地址
              <textarea
                required
                rows={3}
                value={target}
                onChange={(e) => setTarget(e.target.value)}
                placeholder="粘贴 xctesttwo: 开头的地址"
                maxLength={120}
                spellCheck={false}
              />
            </label>
            <label>
              转账金额
              <input
                inputMode="decimal"
                value={amount}
                required
                onChange={(e) => setAmount(e.target.value)}
                placeholder="0.00"
                maxLength={20}
              />
              <small>可用 {money(snap!.available)} 测试币，需预留手续费</small>
            </label>
            <Notice>请核对收款网络和地址。下一步会列出手续费及找零。</Notice>
            <button className="btn" disabled={busy || !online || hold}>
              核对转账
              <ArrowRight />
            </button>
          </form>
        )
      case 'verify':
        return (
          draft && (
            <form className="stack" onSubmit={send}>
              {releaseId && (
                <Notice warning>
                  将这笔尚未锁定的备款转回自己的收款地址。确认后不能再用于原单锁款，已支付的费用不退。
                  <code>{releaseId}</code>
                </Notice>
              )}
              <div className="big">
                {money(draft.amount)} <small>测试币</small>
              </div>
              <div className="panel">
                <span>收款地址</span>
                <code>{draft.to}</code>
              </div>
              <div className="panel">
                <Field label="网络">
                  {__LAB__ ? '本机隔离链 · xctest2' : '团队测试链 · xctest2'}
                </Field>
                <Field label="手续费">{money(draft.fee)}</Field>
                <Field label="找零回本钱包">{money(draft.change)}</Field>
                <Field label={releaseId ? '原备款金额' : '总支出'}>
                  {money(draft.amount + draft.fee)} 测试币
                </Field>
                <Field label="使用资金">
                  {dailyRequired
                    ? draft.inputs.some((c) => c.script !== draft.inputs[0].script)
                      ? '普通收款和协议账户'
                      : '协议账户'
                    : '普通收款'}
                </Field>
              </div>
              {dailyRequired && (
                <Password name="approval" label="钱包密码" hint="本次需要协议日常钥匙签名" />
              )}
              <button className="btn" disabled={busy} type="submit">
                <ShieldCheck />
                {busy ? '正在核验…' : '确认签名并发送'}
              </button>
              <button
                className="text"
                type="button"
                disabled={busy}
                onClick={() => go(releaseId ? 'home' : 'send')}
              >
                取消转账
              </button>
            </form>
          )
        )
      case 'receipt':
        return (
          <div className="stack">
            <div className="heroIcon">
              {received?.state === 'confirmed' ? <Check /> : <Clock3 />}
            </div>
            <h2>
              {received
                ? states[received.state]
                : receipt.ok
                  ? '已提交，等待确认'
                  : '提交结果待核查'}
            </h2>
            <p>
              {received?.state === 'confirmed'
                ? '已核对有效区块。'
                : '请用以下编号查询原交易，勿重复转账。'}
            </p>
            <div className="panel">
              <span>交易编号</span>
              <code>{receipt.txid}</code>
            </div>
            <button className="btn" onClick={() => go('home')}>
              返回钱包
            </button>
          </div>
        )
      case 'history':
        return <>{activityList(false)}</>
      case 'details':
        return focused ? (
          <div className="stack">
            <div>
              <small>
                {focused.kind
                  ? '钱包净变化'
                  : focused.delta < 0
                    ? '总支出（含手续费）'
                    : '到账金额'}
              </small>
              <div className="big">
                {money(focused.delta)} <small>测试币</small>
              </div>
            </div>
            <div className="panel">
              {focused.kind && (
                <Field label={recordLabel(focused.kind)}>{money(focused.principal!)} 测试币</Field>
              )}
              {!focused.kind && focused.delta < 0 && focused.to && focused.fee != null && (
                <Field label="转账金额">{money(-focused.delta - focused.fee)}</Field>
              )}
              <Field label="交易状态">
                {focused.superseded ? '原交易已被替代' : states[focused.state]}
              </Field>
              <Field label="确认次数">{focused.confirmations}</Field>
              <Field label="区块高度">{focused.height ?? '—'}</Field>
              <Field label="记录时间">{date(focused.time)}</Field>
              <Field label="整笔手续费">{focused.fee === null ? '—' : money(focused.fee)}</Field>
            </div>
            {focused.to && (
              <div className="panel">
                <span>收款地址</span>
                <code>{focused.to}</code>
              </div>
            )}
            {focused.txid === recoverable && focused.state === 'unknown' && (
              <>
                <Notice warning>
                  请先核对原交易编号。只有服务未收到交易时才能补交原签名。若已受理，请等待确认，勿重新转账。
                </Notice>
                <button className="btn second" disabled={busy || !online} onClick={resumePayment}>
                  仅提交原交易
                </button>
              </>
            )}
            <div className="panel">
              <span>交易编号</span>
              <code>{focused.txid}</code>
            </div>
            <CopyButton value={focused.txid} text="复制交易编号" />
            <small>手续费由转出方支付。</small>
          </div>
        ) : (
          <Notice warning>暂时无法核对这笔交易，请返回记录刷新。</Notice>
        )
      case 'settings':
        return (
          <div className="stack">
            <div className="panel">
              <Field label="网络">
                {__LAB__ ? '本机隔离链 · xctest2' : '团队测试链 · xctest2'}
              </Field>
              <Field label="钱包版本">{chrome.runtime.getManifest().version}</Field>
              <Field label="自动锁定">闲置 5 分钟</Field>
            </div>
            <button className="menu" onClick={() => go('connection')}>
              <Server />
              网络信息 · 自动同步
              <ChevronRight />
            </button>
            <button className="menu" onClick={() => go('backup')}>
              <Download />
              下载加密备份
              <ChevronRight />
            </button>
            <button className="menu" onClick={() => go('password')}>
              <KeyRound />
              修改钱包密码
              <ChevronRight />
            </button>
            <button
              className="btn second"
              onClick={() => {
                lock()
                chrome.storage.local.set({ lockedAt: Date.now() })
              }}
            >
              <LockKeyhole />
              锁定钱包
            </button>
            <small>在新浏览器配置中选择「恢复钱包」即可导入备份，无需覆盖本机钱包。</small>
          </div>
        )
      case 'password':
        return (
          <form onSubmit={submit}>
            <Password label="当前钱包密码" name="old" hint="输入当前钱包密码" />
            <NewPassword reset />
            <Notice>
              原地址和订单权限保持不变。旧版加密资料和旧备份仍可用原钱包密码解锁。修改后请重新备份，网页需要重新授权。
            </Notice>
            <button className="btn" disabled={busy}>
              {busy ? '正在更新…' : '保存新钱包密码'}
            </button>
          </form>
        )
    }
  }
  return (
    <div className="shell">
      <header>
        {topLevel ? (
          <div className="brand">
            <Mark />
            xChain 通用钱包
          </div>
        ) : (
          <button className="icon" aria-label="返回" disabled={busy} onClick={() => go(back)}>
            <ArrowLeft />
          </button>
        )}
        {!topLevel ? (
          <b>{labels[page]}</b>
        ) : (
          <span className="badge">
            <i />
            {__FOLLOWER__ ? '团队跟随节点' : __LAB__ ? '本地测试' : '团队测试'}
          </span>
        )}
        <div className="tools">
          {page === 'home' && (
            <button className="icon" aria-label="设置" title="设置" onClick={() => go('settings')}>
              <Settings />
            </button>
          )}
          <button
            className="icon expand"
            title="在新标签页打开"
            aria-label="在新标签页打开"
            onClick={() => link(chrome.runtime.getURL('index.html'))}
          >
            <Maximize2 />
          </button>
        </div>
      </header>
      <main key={page}>
        {hint && page === 'backup' && (
          <div role="status" className="success">
            {hint}
          </div>
        )}
        {walletPage()}
        {!['home', 'connection'].includes(page) && issue && (
          <button className="message" disabled={syncing} onClick={refresh}>
            <RefreshCw />
            <span>
              {issue} · {syncing ? '正在同步…' : '重试刷新'}
            </span>
          </button>
        )}
        {error && (
          <div role="alert" className="error">
            {error}
          </div>
        )}
        {hint && page !== 'backup' && (
          <div role="status" className="success">
            {hint}
          </div>
        )}
      </main>
      <footer>
        <span className={online ? 'live' : ''}>
          <i />
          {online ? '已同步 · ' + snap?.height : 'xctest2'}
        </span>
        <span>
          <ShieldCheck />
          本机签名
        </span>
      </footer>
    </div>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
