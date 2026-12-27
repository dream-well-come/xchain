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
import {
  open,
  passwordPolicy,
  protect,
  saveVault,
  validate,
  restoreFile,
  download,
  pack,
  unpack,
  type Vault,
} from './vault'
import {
  balance,
  money,
  toUnits,
  journal,
  reconcile,
  transmit,
  Rejected,
  type Entry,
  type Snapshot,
} from './api'
import { quote, sign, type Quote } from './core'
import './app.css'

type Page =
  | 'load'
  | 'start'
  | 'create'
  | 'recover'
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
  backup: '备份钱包',
  unlock: '解锁钱包',
  receive: '收款',
  send: '转账',
  verify: '确认转账',
  settings: '设置',
  password: '修改密码',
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
          maxLength={256}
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
function NewPassword() {
  return (
    <>
      <Password label="钱包密码" name="pass" hint="至少 12 个字符" autoComplete="new-password" />
      <Password label="确认密码" name="repeat" hint="再次输入密码" autoComplete="new-password" />
    </>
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
    [vault, store] = useState<Vault>()
  const current = useRef<Uint8Array | null>(null),
    generation = useRef(0),
    revision = useRef(0),
    activity = useRef(Date.now())
  const [snap, update] = useState<Snapshot>(),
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
  const address = vault?.address || ''
  const locked = () => !current.current
  const guard = (id: number) => {
    if (id !== generation.current) throw Error('钱包已锁定')
  }
  function go(next: Page) {
    fail('')
    notify('')
    setManualCopy(false)
    show(next)
    if (next !== 'verify') setDraft(undefined)
  }
  async function openFaucet() {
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
    chrome.storage.local
      .get('vault')
      .then(({ vault: v }) => {
        if (v) {
          store(validate(v))
          go('unlock')
        } else go('start')
      })
      .catch(() => {
        fatal(true)
        fail('无法读取本机钱包，请保留现有数据，在新浏览器配置中使用加密备份恢复。')
      })
    const watch = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== 'local') return
      if (changes.lockedAt && current.current) lock()
      if (changes.vault && !running.current) {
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
  function enter(seed: Uint8Array, v: Vault, next: Page, id: number) {
    guard(id)
    activity.current = Date.now()
    current.current = seed
    store(v)
    go(next)
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget,
      data = new FormData(form),
      val = (k: string) => String(data.get(k) || '')
    const pass = val('pass')
    await run(async (id) => {
      if (page === 'create') {
        passwordPolicy(pass, val('repeat'))
        const seed = crypto.getRandomValues(new Uint8Array(32))
        try {
          const v = await protect(seed, pass)
          guard(id)
          await saveVault(v)
          enter(seed, v, 'backup', id)
        } finally {
          if (current.current !== seed) seed.fill(0)
        }
      } else if (page === 'recover' || page === 'unlock') {
        const v = page === 'recover' ? await restoreFile(data.get('file') as File) : vault!
        const seed = await open(v, pass)
        try {
          guard(id)
          if (page === 'recover') await saveVault(v)
          enter(seed, v, 'home', id)
          if (page === 'recover') notify('已恢复钱包，余额与交易记录将自动同步。')
        } finally {
          if (current.current !== seed) seed.fill(0)
        }
      } else if (page === 'password') {
        passwordPolicy(pass, val('repeat'))
        if (pass === val('old')) throw Error('请输入不同的新密码')
        const seed = await open(vault!, val('old'))
        try {
          guard(id)
          const v = await protect(seed, pass)
          guard(id)
          await saveVault(v, vault)
          guard(id)
          store(v)
          go('backup')
          notify('密码已更新。旧备份仍需旧密码，请重新备份。')
        } finally {
          seed.fill(0)
        }
      } else if (page === 'send') {
        const amountUnits = toUnits(amount)
        const fresh = await balance(address)
        guard(id)
        if (await reconcile(fresh)) throw Error('上一笔转账仍在核对中，请稍后查看记录')
        guard(id)
        update(fresh)
        const q = quote(address, fresh.utxos, target.trim(), amountUnits, fresh.feePerKb, fresh.dust)
        setDraft(q)
        go('verify')
      }
    })
    if (form.isConnected && page !== 'send')
      form
        .querySelectorAll<HTMLInputElement>('input[name]:not([type=file])')
        .forEach((e) => (e.value = ''))
  }
  async function refresh() {
    if (!address || locked()) return
    const n = ++revision.current
    sync(true)
    try {
      const fresh = await balance(address)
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
    if (!address || !['backup', 'home', 'history', 'details', 'send', 'receipt', 'connection'].includes(page)) return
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
  async function send() {
    if (!draft) return
    await run(async (id) => {
      await navigator.locks.request('xchain-payment', async () => {
        try {
          if (await journal()) throw Error('前一笔交易尚未核清，请先返回首页刷新')
          const s = await balance(address)
          guard(id)
          if (s.history.some((e) => e.delta < 0 && e.state !== 'confirmed'))
            throw Error('上一笔转出仍在核对，请刷新')
          const same = quote(address, s.utxos, draft.to, draft.amount, s.feePerKb, s.dust)
          if (JSON.stringify(same) !== JSON.stringify(draft))
            throw Error('可用资金或手续费发生变化，请重新核对')
          const tx = sign(current.current!, draft)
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
          if (id === generation.current) go('send')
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
        const s = await balance(address)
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
          : page === 'verify'
            ? 'send'
            : 'home'
  const topLevel = ['load', 'start', 'unlock', 'home', 'receipt', 'backup'].includes(page)
  const online = !!snap && !issue
  const focused = snap?.history.find((e) => e.txid === selected)
  const received = snap?.history.find((e) => e.txid === receipt.txid)
  const total = snap ? snap.available + snap.pending + snap.immature : 0
  const backup = () => {
    download(vault!)
    notify('已请求下载，请确认文件已保存并妥善保管。')
  }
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
          <i className={e.delta > 0 ? 'in' : ''}>{e.delta > 0 ? <ArrowDownLeft /> : <ArrowUpRight />}</i>
          <span>
            <b>{e.delta > 0 ? '收款' : '转账 · 含手续费'}</b>
            <small>{date(e.time)}</small>
          </span>
          <span className="align">
            <b className={e.delta > 0 ? 'plus' : ''}>
              {masked ? '••••' : (e.delta > 0 ? '+' : '') + money(e.delta)}
            </b>
            <small className={e.state === 'confirmed' ? '' : 'amber'}>
              {states[e.state]}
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
  function walletPage() {
    switch (page) {
      case 'load':
        return <p>{!fault && '正在读取本机钱包…'}</p>
      case 'start':
        return (
          <div className="welcome center">
            <Emblem />
            <h1>你的 xChain 钱包</h1>
            <p>
              在浏览器里收发测试币。
              <br />
              私钥留在本机，每笔转账由你确认。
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
            <p>设置本机解锁密码。加密备份也使用这个密码。</p>
            <NewPassword />
            <Notice warning>请妥善保存密码。忘记密码后，团队无法代为重置。</Notice>
            <button className="btn" disabled={busy}>
              创建并加密
              <ArrowRight />
            </button>
          </form>
        )
      case 'recover':
        return (
          <form onSubmit={submit}>
            <p>选择之前下载的加密备份，输入备份时使用的钱包密码。</p>
            <label>
              加密备份文件
              <input required type="file" name="file" accept=".json,application/json" />
            </label>
            <Password label="备份密码" name="pass" hint="输入备份时使用的密码" />
            <button className="btn" disabled={busy}>
              恢复钱包
              <ArrowRight />
            </button>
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
          <div className="stack">
            <div className="heroIcon">
              <ShieldCheck />
            </div>
            <h2>保存加密备份</h2>
            <p>换电脑或重装插件时，需要这份文件和备份时的密码。请分开保管。</p>
            <div className="panel">
              <span>你的收款地址</span>
              <code>{address}</code>
            </div>
            <button className="btn" onClick={backup}>
              <Download />
              下载加密备份
            </button>
            <button className="text" onClick={() => go('home')}>
              进入钱包
              <ArrowRight />
            </button>
          </div>
        )
      case 'connection':
        return (
          <div className="stack">
            <div className="panel">
              <Server />
              <b>{__LAB__ ? '本地隔离节点' : '团队钱包接口'}</b>
              <code>{__API__}</code>
              <Field label="同步状态">
                {online ? '已同步 · ' + snap?.height : syncing ? '正在同步…' : '待刷新'}
              </Field>
            </div>
            <Notice>
              解锁后自动同步，无需配置。钱包密码只在本机使用。
              {__LAB__ ? '请保持本地测试服务运行。' : '领取测试币时，请在领取页使用独立密码。'}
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
                <b>我的钱包</b>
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
                总余额{' '}
                <button className="icon" aria-label="隐藏或显示余额" onClick={() => mask(!masked)}>
                  {masked ? <EyeOff /> : <Eye />}
                </button>
              </div>
              <div className={'amount ' + (snap && money(total).length > 10 ? 'long' : '')}>
                <strong>{masked ? '••••' : !snap ? '—' : money(total)}</strong>
                <span>测试币</span>
              </div>
              <div className="breakdown">
                {(['available', 'pending', 'immature'] as const).map((k, i) => (
                  <span key={k}>
                    {['可用', '待确认', '未成熟'][i]}
                    <b>{masked ? '••••' : !snap ? '—' : money(snap[k])}</b>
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
            ) : (
              <>
                <button className="message good" onClick={openFaucet}>
                  <ArrowDownToLine />
                  <span>领取测试币</span>
                  <ExternalLink />
                </button>
                {!__LAB__ && <small>点击会先复制收款地址。请用领取页独立密码登录，再粘贴并核对地址。</small>}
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
            <p>{__LAB__ ? '本机隔离链 · 与团队余额不互通' : '仅接收团队 xctest2 网络的原生测试币'}</p>
            <div className="qr">
              <QRCodeSVG size={166} value={address} level="M" />
            </div>
            <code className="address">{address}</code>
            <CopyButton text="复制地址" value={address} />
            {!__LAB__ && (
              <small>
                {manualCopy ? '自动复制失败，请手动复制上方地址。' : '点击领取会先复制收款地址。'}
                请用领取页独立密码登录，再粘贴并核对地址。
              </small>
            )}
            <button className="text" onClick={manualCopy ? () => link(__FAUCET__) : openFaucet}>
              领取测试币
              <ExternalLink />
            </button>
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
            <div className="stack">
              <div className="big">
                {money(draft.amount)} <small>测试币</small>
              </div>
              <div className="panel">
                <span>收款地址</span>
                <code>{draft.to}</code>
              </div>
              <div className="panel">
                <Field label="网络">{__LAB__ ? '本机隔离链 · xctest2' : '团队测试链 · xctest2'}</Field>
                <Field label="手续费">{money(draft.fee)}</Field>
                <Field label="找零回本钱包">{money(draft.change)}</Field>
                <Field label="总支出">{money(draft.amount + draft.fee)}</Field>
              </div>
              <button className="btn" disabled={busy} onClick={send}>
                <ShieldCheck />
                {busy ? '正在核验…' : '确认签名并发送'}
              </button>
              <button className="text" disabled={busy} onClick={() => go('send')}>
                取消转账
              </button>
            </div>
          )
        )
      case 'receipt':
        return (
          <div className="stack">
            <div className="heroIcon">{received?.state === 'confirmed' ? <Check /> : <Clock3 />}</div>
            <h2>
              {received ? states[received.state] : receipt.ok ? '已提交，等待确认' : '提交结果待核查'}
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
              <small>{focused.delta < 0 ? '总支出（含手续费）' : '到账金额'}</small>
              <div className="big">
                {money(focused.delta)} <small>测试币</small>
              </div>
            </div>
            <div className="panel">
              {focused.delta < 0 && focused.to && focused.fee != null && (
                <Field label="转账金额">{money(-focused.delta - focused.fee)}</Field>
              )}
              <Field label="交易状态">{states[focused.state]}</Field>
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
              <Field label="网络">{__LAB__ ? '本机隔离链 · xctest2' : '团队测试链 · xctest2'}</Field>
              <Field label="钱包版本">1.2.0</Field>
              <Field label="自动锁定">闲置 5 分钟</Field>
            </div>
            <button className="menu" onClick={() => go('connection')}>
              <Server />
              网络信息 · 自动同步
              <ChevronRight />
            </button>
            <button className="menu" onClick={backup}>
              <Download />
              下载加密备份
              <ChevronRight />
            </button>
            <button className="menu" onClick={() => go('password')}>
              <KeyRound />
              修改密码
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
            <Password label="当前密码" name="old" hint="输入当前钱包密码" />
            <NewPassword />
            <button className="btn" disabled={busy}>
              保存新密码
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
            xChain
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
            {__LAB__ ? '本地测试' : '团队测试'}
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
        {walletPage()}
        {!['home', 'connection'].includes(page) && issue && (
          <button className="message" disabled={syncing} onClick={refresh}>
            <RefreshCw />
            <span>{issue} · {syncing ? '正在同步…' : '重试刷新'}</span>
          </button>
        )}
        {error && (
          <div role="alert" className="error">
            {error}
          </div>
        )}
        {hint && (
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
