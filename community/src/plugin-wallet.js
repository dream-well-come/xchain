import { purchaseAttachment, purchaseCheckout } from './wallet-recovery.js';
import { walletBuilds } from './wallet-release.js';
import { coinText, walletBalanceText, maxMoney } from './coins.js';
import { esc } from './ui.js';

// The old local fixture also uses 4178. Do not enable its team extension
// until the market confirms plugin mode and the corresponding network.
const hosted = location.protocol === 'https:';
export const teamPluginOrigin = hosted || location.origin === 'http://127.0.0.1:4178';
const isolatedOrigin = location.origin === 'http://127.0.0.1:4179';
export let pluginEntry = isolatedOrigin;
let build = hosted ? undefined : teamPluginOrigin ? walletBuilds.team : walletBuilds.isolated;
let syncSupported = false;
export function configureSeedWallet({origin, wallet, walletSync}) {
  const team = walletBuilds.team;
  if (!hosted || build || origin !== location.origin || wallet?.id !== team.id ||
      wallet.file !== team.file || !/^[a-f0-9]{64}$/.test(wallet.sha256) || wallet.sha256 === team.sha256)
    throw Error('本站钱包配置不匹配');
  build = wallet;
  syncSupported = walletSync !== undefined;
}
const network = teamPluginOrigin ? '团队测试链' : '本机隔离链';
const actions = new Set(['connect','signMessage','fundOrder','signLock','signRefund']);
if (teamPluginOrigin) actions.add('purchaseSupport').add('checkoutSupport').add('checkoutStatus').add('cancelCheckout')
  .add('openRegistration').add('registrationStatus').add('walletBalance').add('signFunding');
const version = teamPluginOrigin ? walletBuilds.team.file.split('-')[3] : '2.1.0';
const missing = '请使用 Chrome 打开此页面，加载解压后的' + network + '插件 ' + version + '，再重新连接。';
let current, busy = false;

// 锁款只对一个高度有效。失败后只读核对，不重放请求，也不把网络校验失败说成拒签。
async function lockNetworkError(target) {
  let reason = '钱包未能核对本次锁款的网络、区块或交易池状态。';
  if (teamPluginOrigin && Number.isSafeInteger(target) && target > 0) {
    try {
      const res = await fetch('/api/chain-status', {cache:'no-store', redirect:'error', signal:AbortSignal.timeout(6000)});
      if (res.ok) {
        const tip = await res.json();
        if (tip.mode === 'xctest2' && Number.isSafeInteger(tip.height) && tip.height >= 0) {
          if (tip.height >= target) reason = '原锁款只在区块 #' + target + ' 有效，当前已到 #' + tip.height + '，需要重新确认。';
          else reason += ' 当前区块 #' + tip.height + '，目标区块 #' + target + '。';
        }
      }
    } catch { /* 只读核对失败时不推测原因 */ }
  }
  return Object.assign(Error(reason + ' 请刷新「我的交易」，原单仍显示备款已确认时再点「继续锁款」，勿重复备款。'),
    { code:'NETWORK' });
}

async function wallet(action, params, attachment, flow) {
  if (!pluginEntry || !current?.chain?.plugin || !actions.has(action) || self !== top)
    throw Error('请从当前数据市场打开对应网络的插件');
  const runtime = globalThis.chrome?.runtime;
  if (!runtime?.sendMessage) throw Error(missing);
  const id = crypto.randomUUID().replaceAll('-','');
  const message = {v:1,id,network:'xctest2',action,params};
  if (flow && action === 'fundOrder') {
    message.lockPlan = flow.plan;
    message.recovery = flow.recovery;
    let cancelled = false;
    const cancel = () => {
      if (cancelled || flow.signed) return;
      cancelled = true;
      void wallet('cancelCheckout',{checkoutId:id}).catch(() => {});
    };
    flow.close = () => {
      flow.progress.signal.removeEventListener('abort',cancel);
      if (!flow.signed) cancel();
    };
    flow.progress.signal.throwIfAborted();
    flow.progress.signal.addEventListener('abort',cancel,{once:true});
    flow.progress.show(1,'请在钱包核对收款人、总支出和退款权限，一次确认备款与锁款。');
  } else if (flow && action === 'signLock') {
    flow.progress.signal.throwIfAborted();
    if (!flow.confirmed || !attachment || Date.now() >= flow.ends) throw Error('锁款授权无效或已到期。');
    message.checkoutId = flow.id;
    flow.progress.show(3,'正在核对目标区块 #' + params.payment.block + ' 并签署锁款。',flow.txId);
  } else if (attachment && action === 'signLock') message.recovery = attachment.recovery;
  const timeout = action === 'walletBalance' ? 35000 : action.startsWith('checkout') || action === 'cancelCheckout' ? 6000 : 180000;
  let timer, response;
  try {
    response = await Promise.race([
      runtime.sendMessage(build.id,message).catch(() => { throw Error(missing); }),
      new Promise((_,reject) => { timer = setTimeout(() => reject(Error('等待插件确认超时，请核对操作状态')),timeout); })
    ]);
  } finally { clearTimeout(timer); }
  if (response?.v !== 1 || response.id !== id) throw Error('插件响应不匹配，请核对原操作');
  if (response.ok !== true) {
    const loginOnly = (action === 'connect' && !params.registration) ||
      (action === 'signMessage' && params.purpose === 'session');
    if (action === 'signLock' && response.error?.code === 'NETWORK')
      throw await lockNetworkError(params?.payment?.block);
    const error = Error(loginOnly && response.error?.code === 'UNAVAILABLE'
      ? '钱包服务暂时无法核实登录，请稍后重新连接。' : response.error?.message || '插件未授权此次请求');
    error.code = response.error?.code;
    throw error;
  }
  if (!response.result || (action === 'connect' && !params.registration && response.result.network !== 'xctest2'))
    throw Error('插件网络或返回结果不符');
  if (action === 'connect' && !params.registration && teamPluginOrigin)
    return {...response.result, registrationFollow:response.registrationFollow === true,
      walletOrderFunding:response.walletOrderFunding === true};
  if (flow) {
    const keys = action === 'fundOrder' ? ['raw','txid'] : ['digest','publicKey','signature'];
    if (Object.keys(response.result).length !== keys.length ||
        !keys.every(k => typeof response.result[k] === 'string' && response.result[k]))
      throw Error('钱包回执字段不符，已停止提交。请核对原订单。');
  }
  if (flow && action === 'fundOrder') {
    const ends = response.checkout?.ends;
    if (response.checkout?.id !== id || !Number.isSafeInteger(ends) || ends <= Date.now() ||
        ends > Date.now()+180000 || !isTxId(response.result.txid)) throw Error('本次授权与备款不符，已停止提交。');
    Object.assign(flow,{id,ends,txId:response.result.txid,status:()=>wallet('checkoutStatus',{checkoutId:id})});
    flow.progress.show(2,'钱包已签署备款，正在提交。请保留本页和钱包窗口。',flow.txId);
  } else if (flow && action === 'signLock') {
    flow.signed = true;
    flow.progress.show(3,'锁款已签署，正在提交。请勿重复操作。',flow.txId);
  }
  if (attachment) attachment.saved(response.sealedPurchase);
  return response.result;
}

export async function approve(prompt, actor, transferAction, tradeId) {
  const funding = teamPluginOrigin && !current?.chain?.walletAccount ? 'signFunding' : 'fundOrder';
  const allowed = transferAction === 'lock' ? [funding,'signLock'] :
    transferAction === 'refund' ? ['signRefund'] :
    transferAction === 'seal' || !transferAction ? ['signMessage'] : [];
  if (busy || !current || current.chain.guest || actor !== current.did || !prompt ||
      !allowed.includes(prompt.action) ||
      (prompt.action === 'signMessage' && prompt.params?.purpose === 'session'))
    throw Error('请核对当前身份和待确认请求');
  if (teamPluginOrigin && tradeId && prompt.action === funding &&
      current.trades?.some(t => t.id === tradeId && (t.fundingPending || t.termsTxId || t.lockTxId)))
    throw Error('本单已有资金记录，已停止重复备款。请刷新「我的交易」核对原订单。');
  busy = true;
  try {
    let attachment, flow;
    const active = teamPluginOrigin && transferAction === 'lock' && purchaseCheckout(tradeId,actor);
    if (active?.txId) {
      if (!active.confirmed || prompt.action !== 'signLock' || !current.chain.walletAccount)
        throw Error('未收到匹配的原单锁款请求，已停止。');
      flow = active;
    } else if (active && prompt.action === 'fundOrder' && prompt.lockPlan) {
      const {trade,progress,recovery} = active, plan = prompt.lockPlan;
      if (plan.orderId !== tradeId || plan.buyer !== actor || plan.seller !== trade.seller ||
          plan.termsHash !== recovery.termsHash || plan.termsHash !== prompt.params?.termsHash ||
          plan.payment?.secretHash !== recovery.secretHash || plan.payment.amount !== Number(trade.amount) ||
          plan.payment.fee !== Number(trade.lockFee) || plan.payment.fee !== Number(trade.settleFee) ||
          prompt.params.amount !== plan.payment.amount + plan.payment.fee * 2)
        throw Error('收款条件与本机订单不符，已停止备款。');
      try {
        if ((await wallet('checkoutSupport',{})).checkout === 1) {
          flow = active;
          flow.plan = plan;
        }
      } catch (e) { if (e.code !== 'INVALID') throw e; }
      progress.signal.throwIfAborted();
      if (actor !== current.did || current.chain.guest || !current.chain.walletAccount)
        throw Error('钱包身份已变化，请重新核对');
      if (!flow) progress.show(1,'当前插件需分两次确认。请先核对备款，入块后再确认锁款。');
    }
    if (teamPluginOrigin && prompt.action === 'signLock' && tradeId) {
      attachment = purchaseAttachment(tradeId,actor,prompt.params);
      if (attachment && !flow) {
        try {
          if ((await wallet('purchaseSupport',{})).purchase !== 1) throw Error('钱包恢复能力不匹配');
        } catch (e) {
          // 旧版只拒绝这次无签名的能力查询。绝不降级重试已经发出的锁款请求。
          if (e.code !== 'INVALID') throw e;
          attachment.legacy();
          attachment = undefined;
        }
        if (actor !== current.did || current.chain.guest) throw Error('钱包身份已变化，请重新核对');
      }
    }
    const result = await wallet(prompt.action,prompt.params,attachment,flow);
    if (actor !== current.did) throw Error('钱包身份已变化，请核对原操作');
    return {id:prompt.id,result};
  } finally { busy = false; }
}

async function post(action,data) {
  const res = await fetch('/api/plugin/'+action, {method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify(data),redirect:'error'});
  const value = await res.json();
  if (!res.ok) throw Error(value.error || '钱包授权未完成');
  return value;
}

function isTxId(id) {
  return typeof id === 'string' && /^[0-9a-f]{64}$/.test(id) && id !== '0'.repeat(64);
}

function sameWallet(a,b) {
  return a.address === b.address && a.publicKey === b.publicKey && a.refundPublicKey === b.refundPublicKey;
}

async function progress(snapshot) {
  const result = await wallet('registrationStatus',{});
  if (result.phase === 'ready' && result.registrationTxId === undefined)
    throw Error('登记状态已变化。请在扩展程序中重新加载 ' + version + '，再刷新社区，勿重复转账。');
  if (result.address !== snapshot.address || !['pending','active','incoming','duplicate','empty','ready'].includes(result.phase) ||
      ((result.did != null || result.phase === 'active') && !isTxId(result.did)) ||
      (result.phase === 'ready' && (result.did !== null || !isTxId(result.registrationTxId))))
    throw Error('钱包或登记状态已变化，请重新连接');
  if (result.phase === 'duplicate') throw Error('检测到多笔登记款，请先核对原交易，勿重复转账。');
  return result;
}

async function guide(status, snapshot, stage, txId) {
  const auto = snapshot.registrationFollow === true;
  if (stage === 'deposit') {
    status.textContent = '尚未登记 DID。请在钱包中核对余额和费用。';
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'soft';
    open.textContent = '打开登记钱包';
    const note = document.createElement('small');
    note.textContent = auto ? '到账后会自动打开签名窗口，请保留本页。' : '到账后请在这里重新连接。';
    async function launch() {
      open.disabled = true;
      try {
        if ((await wallet('openRegistration',{})).opened !== true) throw Error();
      } catch {
        note.textContent = '在 Chrome 工具栏打开钱包，选择「领取测试币与登记 DID」。旧版请先备份再升级。';
      } finally { open.disabled = false; }
    }
    open.onclick = () => { if (!busy && !open.disabled) void launch(); };
    status.append(open,note);
    await launch();
  } else {
    status.textContent = (stage === 'identity' ? 'DID 登记等待团队链确认。' : '登记款正在到账。') +
      '无需再次领币或登记。' + (auto ? '确认后自动继续，请保留本页。' : '确认后请重新连接。') +
      (txId ? '交易号 ' + txId : '');
  }
  return auto ? {snapshot,stage,txId,until:Date.now()+600000} : false;
}

async function login(status, resume) {
  status.textContent = '正在核对钱包身份。首次连接请在插件中确认网站来源。';
  let snapshot = await wallet('connect',{});
  let registrationTxId;
  if (resume) {
    if (!sameWallet(snapshot,resume.snapshot) || snapshot.registrationFollow !== true ||
        (resume.did ? snapshot.status !== 'active' || snapshot.did !== resume.did :
          snapshot.status !== 'unregistered' || snapshot.did !== null))
      throw Error('钱包或登记记录已变化，请核对原交易，勿重复登记。');
    if (!resume.did) registrationTxId = resume.registrationTxId;
  } else if (teamPluginOrigin && snapshot.status === 'pending') {
    return guide(status,snapshot,'identity',snapshot.did);
  } else if (teamPluginOrigin && snapshot.status === 'unregistered' && snapshot.registrationFollow) {
    // Do not request a login proof simply to direct an unfunded wallet to the faucet.
    status.textContent = '正在查找已到账或待确认的登记款，请勿重复转账。';
    const state = await progress(snapshot);
    if (state.phase === 'empty') return guide(status,snapshot,'deposit');
    if (state.phase === 'incoming') return guide(status,snapshot,'incoming');
    if (state.phase !== 'ready') return guide(status,snapshot,'identity',state.did);
    registrationTxId = state.registrationTxId;
  }
  let next;
  for (let attempt = 0; ; attempt++) {
    try {
      const {registrationFollow,walletOrderFunding,...publicSnapshot} = snapshot;
      if (teamPluginOrigin && walletOrderFunding === true && snapshot.status === 'active' && isTxId(snapshot.did))
        publicSnapshot.walletOrderFunding = true;
      if (registrationTxId) {
        status.textContent = '登记款已到账，正在核对这笔交易。无需再次转账。';
        publicSnapshot.registrationTxId = registrationTxId;
      }
      next = await post('connect',{snapshot:publicSnapshot});
      break;
    } catch (e) {
      // This precise refusal precedes issuance of a login challenge. Never replay authorize.
      const proposalRefused = registrationTxId && e.message === '暂时无法核对这笔 DID 登记，请在钱包中查看确认状态，勿重复转账。';
      if (!teamPluginOrigin || attempt || (!proposalRefused && e.message !== '钱包与社区链尖不同，请重新连接')) throw e;
      status.textContent = '正在重新核对区块和身份…';
      const fresh = await wallet('connect',{});
      if (!sameWallet(snapshot,fresh) || snapshot.did !== fresh.did || snapshot.status !== fresh.status)
        throw Error('钱包身份已变化，请重新连接');
      if (proposalRefused && fresh.height === snapshot.height && fresh.tip === snapshot.tip) throw e;
      snapshot = fresh;
    }
  }
  if (registrationTxId) {
    if (snapshot.did !== null || snapshot.status !== 'unregistered' || next.prompt?.action !== 'connect' ||
        !next.prompt.params?.registration) throw Error('登记请求不符，请核对原交易，勿重复转账。');
  } else {
    const sign = next.prompt;
    if (sign?.action !== 'signMessage' || sign.params.purpose !== 'session') throw Error('登录请求无效');
    status.textContent = teamPluginOrigin && snapshot.status === 'unregistered'
      ? '当前插件使用旧版登记流程。升级到 ' + version + ' 可免去登记前的登录签名。'
      : '请在插件中确认登录签名。此操作不支付资金。';
    next = await post('authorize',{id:sign.id,result:await wallet(sign.action,sign.params)});
  }
  if (next.registrationRequired === true) {
    if (!teamPluginOrigin || snapshot.did || snapshot.status !== 'unregistered' || next.amount !== 150000 ||
        !/^xctesttwo:[a-z0-9]{61}$/.test(next.address)) throw Error('登记准备信息不符，请重新连接');
    if (resume) throw Error('原登记款暂不可用，请核对交易记录，勿重复转账。');
    return guide(status,snapshot,'deposit');
  }
  if (next.prompt) {
    const create = next.prompt;
    if (snapshot.did || create.action !== 'connect' || !create.params.registration) throw Error('身份登记请求无效');
    status.textContent = teamPluginOrigin
      ? '请在团队版插件中核对登记。身份凭证 0.001 测试币，手续费 0.0005 测试币。'
      : '请确认在隔离链登记 DID。凭证和手续费由测试环境提供。';
    next = await post('authorize',{id:create.id,result:await wallet(create.action,create.params)});
  }
  if (next.pending === true) {
    if (!teamPluginOrigin || !isTxId(next.txId)) throw Error('登记状态待核实，请勿重复签名');
    return guide(status,snapshot,'identity',next.txId);
  }
  // The server has already issued its session cookie. Revoke it even if
  // the final wallet check throws, e.g. when the team node is syncing.
  try {
    const connected = await wallet('connect',{});
    if (!next.did || next.did !== connected.did || (snapshot.did && snapshot.did !== next.did) ||
        !sameWallet(snapshot,connected))
      throw Error('钱包身份已变化，请重新连接');
    return true;
  } catch (err) {
    try { await post('logout',{}); }
    catch { throw Error('登录复核失败，无法确认会话已断开。请刷新页面核对当前身份。'); }
    throw err;
  }
}

let reading, lastRead = 0;
function paintBalance() {
  for (const node of document.querySelectorAll('[data-wallet-balance]'))
    node.textContent = walletBalanceText(current.chain);
  const note = document.querySelector('[data-balance-note]');
  if (note) note.textContent = current.chain.balanceIssue || '';
}

// Never block the market or request a new permission while refreshing a balance.
export async function refreshBalance(force = false) {
  const {did,chain} = current;
  if (!teamPluginOrigin || chain.guest || !chain.walletAccount || busy || document.hidden) return;
  if (reading) {
    if (reading.did === did && reading.account === chain.walletAccount) return reading.promise;
    await reading.promise;
    if (current.did === did && current.chain.walletAccount === chain.walletAccount) return refreshBalance(true);
    return;
  }
  if (!force && Date.now()-lastRead < 10000) return;
  const account = chain.walletAccount;
  const valid = () => current.did === did && current.chain.walletAccount === account && !current.chain.guest;
  reading = { did, account, promise:(async () => {
    try {
      const value = await wallet('walletBalance',{});
      if (!valid()) return;
      if (value.network !== 'xctest2' || value.did !== did || value.address !== account ||
          !Number.isSafeInteger(value.height) || value.height < current.chain.height || !isTxId(value.tip) ||
          !Number.isSafeInteger(value.available) || value.available < 0 || BigInt(value.available) > maxMoney)
        throw Error('钱包身份或区块不一致，请检查当前钱包后刷新。');
      Object.assign(current.chain,{walletAvailable:String(value.available),balanceIssue:''});
    } catch (error) {
      if (!valid()) return;
      current.chain.walletAvailable = null;
      current.chain.balanceIssue = error.code === 'BUSY' ? '钱包正在处理其他请求，稍后会自动刷新。' :
        '未能核对钱包可用余额，请检查插件和连接后刷新。';
    } finally {
      reading = undefined;
      lastRead = Date.now();
      if (valid()) paintBalance();
    }
  })() };
  return reading.promise;
}

// The market can be online while the separate wallet index is still warming.
// Poll only public metadata. Readiness never triggers a wallet operation.
function watchStartup(modal, control) {
  const panel = modal.querySelector('[data-wallet-sync]');
  const label = panel.querySelector('span'), bar = panel.querySelector('progress');
  let timer, until;
  async function check() {
    if (!modal.open) return;
    if (Date.now() >= until) {
      label.textContent = '钱包服务仍未就绪，已暂停检查。请稍后重新打开钱包。';
      bar.hidden = true;
      panel.hidden = false;
      return;
    }
    if (document.hidden) {
      timer = setTimeout(check,3000);
      return;
    }
    let sync;
    try {
      const response = await fetch(hosted ? '/api/seed-config' : '/api/wallet-sync',{cache:'no-store',credentials:'omit',redirect:'error',
        signal:AbortSignal.timeout(6000)});
      if (response.ok) {
        const data = await response.json();
        sync = hosted ? data.walletSync : data;
      }
    } catch { /* Keep the controls paused until a fresh check succeeds. */ }
    if (!modal.open) return;
    bar.hidden = true;
    if (sync?.phase === 'ready') {
      control.disabled = false;
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    if (sync?.phase === 'indexing' && Number.isSafeInteger(sync.height) && sync.height >= 0 &&
        Number.isSafeInteger(sync.target) && sync.target > sync.height) {
      label.textContent = '钱包正在同步区块，已核验 ' + sync.height + ' / ' + sync.target + '。完成后即可操作。';
      bar.max = sync.target;
      bar.value = sync.height;
      bar.hidden = false;
    } else if (sync?.phase === 'starting') {
      label.textContent = '市场已连接，钱包正在启动。请稍候。';
    } else if (sync?.phase === 'checking') {
      label.textContent = '钱包区块已同步，正在核对交易和协议状态。';
    } else {
      label.textContent = '钱包服务暂时无法连接，稍后自动检查。你可以继续浏览市场。';
    }
    timer = setTimeout(check,sync?.phase === 'unavailable' || !sync ? 5000 : 3000);
  }
  modal.addEventListener('close',() => clearTimeout(timer),{once:true});
  return () => {
    clearTimeout(timer);
    control.disabled = true;
    until = Date.now() + 900000;
    void check();
  };
}

export function showWallet(preserveDraft) {
  if (!current || document.querySelector('[data-plugin-panel]')) return;
  const guest = current.chain.guest;
  const modal = document.createElement('dialog');
  modal.dataset.pluginPanel = '';
  modal.setAttribute('aria-labelledby','plugin-title');
  const label = guest ? '连接钱包' : '我的钱包';
  modal.innerHTML = '<form method="dialog"><div class="row"><h2 id="plugin-title">'+label+
    '</h2><button type="submit" class="outline" aria-label="关闭">关闭</button></div>'+
    '<small>'+network+' · xChain Wallet '+version+' 下载版</small>' +
    (guest ? '<p>使用 Chrome 插件授权 DID。私钥和口令留在插件中。付款只授权当前订单。</p>'+
      (teamPluginOrigin
        ? '<p>已有 DID 可直接签名登录。首次使用会自动检查登记款，仅在余额不足时提示领币。登记需 0.0015 测试币，准备登记款另收转账手续费。</p>'
        : '<p>首次登记可领取 1 测试币。隔离链重启后，身份、订单和余额会清空。</p>')+
      '<details><summary>安装插件</summary><p>下载并解压插件。在 Chrome 的扩展程序管理页开启开发者模式，选择「加载已解压的扩展程序」，选中含 manifest.json 的目录。</p>'+
      (hosted ? '<p>请使用本站专用版本，在独立 Chrome 配置中安装。请先核对运营方公布的摘要，不要卸载现有钱包。</p>' : '')+
      (teamPluginOrigin ? '<p>已有旧版请先下载加密备份，保留原资料。官方 Team 独立版不支持网页授权。</p>' : '')+'<p>插件 ID<br><code>'+build.id+'</code></p><p>SHA-256<br><code>'+build.sha256+'</code></p></details>' :
      '<div class="row"><b>当前 DID</b><button type="button" class="link" data-copy-did>复制 DID</button></div>'+
      '<code data-current-did>'+esc(current.did)+'</code>'+
      '<small>本次登录自签名授权成功起有效 1 小时，刷新不会延长。</small>'+
      (teamPluginOrigin ? (current.chain.walletAccount ?
        '<div class="row"><h3 data-wallet-balance>'+walletBalanceText(current.chain)+'</h3><button class="link" type="button" data-refresh-balance>刷新余额</button></div>'+
        '<small data-balance-note>'+esc(current.chain.balanceIssue || '')+'</small>'+
        '<p>包括已到账的测试币和可用的交易收入，买数据时直接使用。待确认、已备款和已锁定的金额不计入可用余额。</p>' :
        '<p>请更新至团队钱包 '+version+' 并重新登录，即可查看可用余额和使用领取的测试币下单。</p><a class="soft" href="/wallet-extension.zip" download>下载新版插件</a>') :
        '<h3>协议可用余额 · '+coinText(current.chain.protocolBalance)+'</h3>')+
      '<p>请在 Chrome 工具栏打开 xChain Wallet 查看总余额、转账或收款。'+
      (teamPluginOrigin ? '领取测试币请点插件首页的「领取测试币」。' : '')+
      (teamPluginOrigin && current.chain.walletAccount ?
        '断开登录后，网站读取余额的授权最多保留至签名后 1 小时。可随时在插件中撤销网站授权。' :
        '断开社区登录后，插件中的网站权限仍可单独管理。')+'</p>')+
    (syncSupported ? '<div data-wallet-sync aria-live="polite" hidden><span></span><progress aria-label="钱包区块同步进度" hidden></progress></div>' : '')+
    '<p role="status" aria-live="polite"></p><footer class="row">'+
    (guest ? '<a class="soft" href="/wallet-extension.zip" download>下载插件</a><button type="button" class="primary" data-connect-now>连接并授权 DID</button>' :
      '<button type="button" class="outline" data-disconnect>断开连接</button>')+'</footer></form>';
  const button = modal.querySelector(guest ? '[data-connect-now]' : '[data-disconnect]');
  const status = modal.querySelector('[role=status]');
  if (!guest) {
    const refresh = modal.querySelector('[data-refresh-balance]');
    if (refresh) refresh.onclick = async () => {
      refresh.disabled = true;
      try { await refreshBalance(true); }
      finally { refresh.disabled = false; }
    };
    const copy = modal.querySelector('[data-copy-did]');
    const did = modal.querySelector('[data-current-did]').textContent;
    copy.onclick = async () => {
      if (busy || copy.disabled || current.did !== did) return;
      copy.disabled = true;
      try {
        await navigator.clipboard.writeText(did);
        status.textContent = '已复制完整 DID。';
      } catch {
        status.textContent = '无法访问剪贴板，请选中上方完整 DID 后手动复制。';
      } finally { copy.disabled = false; }
    };
  }
  modal.addEventListener('cancel',event => { if (busy) event.preventDefault(); });
  modal.addEventListener('submit',event => {
    event.stopPropagation();
    if (busy) event.preventDefault();
  });
  let waiting, timer, checking = false;
  function stopWaiting() {
    clearTimeout(timer);
    waiting = undefined;
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => checkProgress(false),15000);
  }
  async function checkProgress(manual) {
    const step = waiting;
    if (!step || checking) return;
    if (Date.now() >= step.until) {
      stopWaiting();
      status.textContent = '已停止自动检查。请重新连接核对到账和登记状态，勿重复转账。' +
        (step.txId ? '交易号 ' + step.txId : '');
      button.textContent = '重新连接';
      return;
    }
    if (document.hidden || busy) return schedule();
    clearTimeout(timer);
    checking = button.disabled = true;
    try {
      const state = await progress(step.snapshot);
      if (step !== waiting || !modal.open || !current.chain.guest) return;
      if (document.hidden) return schedule();
      if (state.phase === 'active') {
        if (step.txId && step.txId !== state.did) throw Error('DID 与提交的交易号不一致，请核对原交易。');
      } else if (step.stage === 'identity' || state.phase !== 'ready') {
        if (state.phase === 'pending' || state.phase === 'incoming') {
          if (state.phase === 'pending' && state.did) {
            if (step.txId && step.txId !== state.did) throw Error('DID 与提交的交易号不一致，请核对原交易。');
            step.txId = state.did;
          }
          const stage = state.phase === 'pending' ? 'identity' : 'incoming';
          if (step.stage === 'deposit' || stage === 'identity') {
            step.stage = stage;
            status.textContent = (stage === 'identity' ? 'DID 登记' : '登记款') +
              '等待团队链确认，确认后自动继续。请勿重复转账。' + (step.txId ? '交易号 ' + step.txId : '');
          }
        }
        return schedule();
      }
      stopWaiting();
      return perform({...step,did:state.did,registrationTxId:state.registrationTxId});
    } catch (e) {
      if (step !== waiting) return;
      if (!manual && ['NETWORK','UNAVAILABLE','BUSY'].includes(e.code)) return schedule();
      stopWaiting();
      status.textContent = e.message;
      button.textContent = '重新核对身份';
    } finally {
      checking = false;
      if (!busy) button.disabled = false;
    }
  }
  modal.addEventListener('close', () => {
    stopWaiting();
    modal.remove();
  }, {once:true});
  let checkStartup;
  button.onclick = () => { if (!button.disabled) return waiting ? checkProgress(true) : perform(); };
  async function perform(resume) {
    if (busy) return;
    busy = button.disabled = true;
    let recheck = false;
    try {
      if (guest) {
        const outcome = await login(status,resume);
        if (outcome !== true) {
          button.textContent = outcome ? '检查进度' : '确认后重新连接';
          if (outcome) {
            waiting = outcome;
            schedule();
          }
          return;
        }
      } else await post('logout',{});
      if (guest && preserveDraft) {
        await preserveDraft();
        modal.close();
      } else location.reload();
    } catch (e) {
      status.textContent = e.message;
      if (guest) button.textContent = '重新连接';
      recheck = guest && e.code === 'UNAVAILABLE';
    } finally {
      busy = button.disabled = false;
      if (recheck) checkStartup?.();
      if (guest && preserveDraft && !current.chain.guest && current.chain.walletAccount) void refreshBalance(true);
    }
  }
  document.querySelector('#community').append(modal);
  modal.showModal();
  const control = guest ? button : modal.querySelector('[data-refresh-balance]');
  if (syncSupported && control) {
    checkStartup = watchStartup(modal,control);
    checkStartup();
  }
}
export function useWallet(state) {
  const chain = state.chain;
  if (!build || chain?.plugin !== true || !(teamPluginOrigin || isolatedOrigin) ||
      chain.team !== teamPluginOrigin || chain.isolated !== isolatedOrigin ||
      (teamPluginOrigin && (!Number.isSafeInteger(chain.height) || chain.height < 2073)))
    throw Error('数据市场和插件网络不匹配，请核对链状态');
  if (!hosted) syncSupported = teamPluginOrigin && chain.walletSync === true;
  pluginEntry = true;
  if (current && current.did !== state.did && !busy) {
    location.reload();
    throw Error('钱包身份已变更');
  }
  const same = current?.did === state.did && current?.chain.walletAccount === chain.walletAccount;
  if (teamPluginOrigin && chain.walletAccount && !chain.guest) {
    chain.walletAvailable = same ? current.chain.walletAvailable : null;
    chain.balanceIssue = same ? current.chain.balanceIssue : '';
  }
  current = state;
  if (teamPluginOrigin && chain.walletAccount && !chain.guest) void refreshBalance(!same);
  if (location.hash === '#wallet') {
    history.replaceState(null,'',location.pathname);
    showWallet();
  }
}
if (teamPluginOrigin || isolatedOrigin) document.addEventListener('click',event => {
  if (event.target.closest('[data-wallet-connect]')) showWallet();
});
