import { extensionId, zipSHA256 } from './wallet-release.js';
import { checkWallet, orderRows, quote } from './wallet-model.js';
import { coins, coinText, parseCoins } from './coins.js';
import { checkTeam, purposes } from './wallet-team.js';
import { bindSend } from './wallet-send.js';

const $ = id => document.getElementById(id);
const text = (id, value) => { $(id).textContent = value; };
const element = (tag, label, className = '') => {
  const el = document.createElement(tag);
  el.textContent = label;
  el.className = className;
  return el;
};
let summary, state, side = 'all', hidden = false, requestId = 0;
// 4197 首次查账尚未收到 mode。轮询只发 GET，转账和重交始终需要再次手动确认。
const teamEntry = location.origin === 'http://127.0.0.1:4197';
let team = false, retryRead = false, pollTimer;
const shouldPoll = () => teamEntry || team || retryRead;
const ext = $('extension'), panels = document.querySelector('.panels');
const isolatedCopy = Object.fromEntries(['details-title','address-hint','copy-label','extension-description'].map(k => [k,$(k).textContent]));
const openSend = bindSend(() => summary, () => load(selected()));
try { hidden = sessionStorage.getItem('web3ai.hideAmount') === '1'; } catch {}
function status(value, kind) {
  text('wallet-status', value);
  $('wallet-status').dataset.state = kind;
}
function teamView(enabled) {
  team = enabled;
  document.body.classList.toggle('team',enabled);
  for (const id of ['team-profile','start-send','breakdown','market-info','ledger']) $(id).hidden = !enabled;
  text('address-label',enabled ? '收款' : '账户地址');
  if (enabled) {
    if (ext.parentNode === panels) document.querySelector('main').append(ext);
    text('details-title','普通收款地址');
    text('address-hint','仅接收 xctest2 测试币。此地址可用于 v1.2.0 扩展转入，到账确认后可在工作台交易。');
    text('copy-label','复制收款地址');
    text('extension-description','插件账户单独保管密钥，可与普通地址互转。交易时可用 R9 插件签名备款，锁款和退款仍由工作台账户签名。取消或退款后，资金留在买家市场账户。');
  } else {
    if (ext.parentNode !== panels) panels.append(ext);
    for (const [k,v] of Object.entries(isolatedCopy)) text(k,v);
  }
}
function showActivity() {
  const history = $('history'), recovery = $('unresolved');
  history.replaceChildren();
  recovery.replaceChildren();
  const unresolved = summary.unresolved ?? [];
  $('recovery').hidden = !unresolved.length;
  for (const row of unresolved) {
    const entry = element('div','','activity'), body = element('div','');
    const retry = element('button','核对原交易','border');
    retry.onclick = () => openSend(row);
    body.append(element('b',purposes[row.purpose]),element('code',row.txId));
    entry.append(body,retry);
    recovery.append(entry);
  }
  if (!summary.history.length) history.append(element('p','暂无钱包流水','activity'));
  for (const row of summary.history) {
    const entry = element('div','','activity'), body = element('div','');
    const label = row.height == null ? '待确认' : '区块 #' + row.height.toLocaleString('en-US') + ' · 已确认 ' + row.confirmations + ' 次';
    body.append(element('b',label),element('code',row.txId));
    const sign = row.amount.startsWith('-') ? '−' : row.amount === '0' ? '' : '+';
    const value = hidden ? '••••••' : sign + coinText(row.amount.replace(/^-/,''));
    entry.append(body,element('strong',value,!hidden && sign === '+' ? 'incoming' : ''));
    history.append(entry);
  }
}

function showAmounts() {
  if (!summary) return;
  const value = hidden ? '••••••' : coins(summary.available);
  text('amount', value);
  text('meta', team ? '普通地址与市场账户合计' :
    (hidden ? '已预留  ••••••' : '已预留  ' + coinText(summary.reserved)));
  if (team) {
    for (const key of ['ordinary','market','reserved','pending']) text(key,hidden ? '••••••' : coins(summary[key]));
    showActivity();
  }
  $('amount').closest('.balance').classList.toggle('long', value.length > 8);
  $('slash').toggleAttribute('hidden', !hidden);
  $('mask').title = hidden ? '显示金额' : '隐藏金额';
  $('mask').setAttribute('aria-label', $('mask').title);
}

function showOrders() {
  const panel = $('records');
  panel.replaceChildren();
  if (!state) return;
  const rows = orderRows(state, side);
  if (rows.length === 0) {
    const empty = element('div','','empty');
    empty.innerHTML = '<svg aria-hidden="true" viewBox="0 0 56 56"><circle cx="28" cy="28" r="27" fill="#f2f6ff" stroke="none"/><path d="M16 12h19l6 7v24H16z" fill="#fff"/><path d="M35 12v7h6M21 24h14m-14 6h9m-9 6h6"/><circle cx="39" cy="39" r="8" fill="#e3edff"/><path d="M35 39h8m-4-4v8"/></svg>';
    empty.append(element('b',side === 'all' ? '还没有市场订单' : side === 'buy' ? '暂无买入订单' : '暂无卖出订单'),
      element('span',team ? '进入数据市场后，可在这里跟踪订单和结算进度。' : '本机市场按需备款，余额为零也能体验交易。'));
    const link = element('a','去数据市场');
    link.href = '/';
    empty.append(link);
    panel.append(empty);
  }
  for (const entry of rows) {
    const row = element('div','','order-row');
    row.append(element('span',entry.kind === 'buy' ? '买入' : '卖出','tag '+entry.kind),
      element('b',entry.title),element('small',entry.status),element('span',hidden ? '••••••' : '标价 ' + coinText(entry.amount)));
    panel.append(row);
  }
}

function clearView() {
  summary = state = null;
  for (const name of ['details','pricing','send']) if ($(name).open) $(name).close();
  for (const name of ['address','address-owner','market-address','copy-feedback','quote','meta','unit','height',
    'ordinary','market','reserved','pending','history','unresolved','team-profile']) text(name,'');
  text('network',team ? '团队测试链 · xctest2' : '市场账户');
  text('amount','—');
  $('height').hidden = $('recovery').hidden = true;
  $('mask').disabled = $('show-address').disabled = $('estimate').disabled = $('start-send').disabled = true;
  $('records').replaceChildren();
}
async function read(url, did) {
  const response = await fetch(url, {headers:did && !team ? {'X-Demo-Did':did} : {},signal:AbortSignal.timeout(15000), cache:'no-store',redirect:'error'});
  if (response.status === 401) location.replace('/login.html');
  if (!response.ok) throw Object.assign(Error('读取失败'), {status:response.status});
  return response.json();
}
function schedule() {
  clearTimeout(pollTimer);
  if (shouldPoll() && !document.hidden && navigator.onLine) pollTimer = setTimeout(refreshTeam,5000);
}
function refreshTeam() {
  if (!shouldPoll() || document.hidden || !navigator.onLine) return;
  if ($('refresh').disabled || document.querySelector('dialog[open]')) return schedule();
  load(selected(),true);
}
async function load(did, silent = false) {
  const serial = ++requestId;
  clearTimeout(pollTimer);
  if (!silent) {
    clearView();
    status('正在核对账户…','loading');
  }
  $('refresh').disabled = $('identity').disabled = true;
  $('reset-identity').hidden = true;
  try {
    let wallet, current;
    for (let attempt = 0; attempt < 2; attempt++) {
      wallet = await read('/api/wallet', did);
      if (serial !== requestId) return;
      if ((teamEntry || team) && wallet.mode !== 'team') throw Error('团队链状态不符');
      if (['demo','xctest2'].includes(wallet.mode)) {
        retryRead = false;
        const demo = wallet.mode === 'demo';
        clearView();
        teamView(false);
        $('account').hidden = true;
        text('network',demo ? '本地演示' : '外接节点');
        text('meta',demo ? '演示模式不记录链上余额' : '请在授权钱包内查询余额');
        status(demo ? '当前使用模拟回执，未连接隔离链。' : '当前服务不提供外接账户余额。','ready');
        $('records').append(element('p','请前往「我的交易」查看订单。','empty'));
        return;
      }
      if (wallet.mode === 'team') {
        teamView(true);
        try { sessionStorage.removeItem('demo-did'); } catch {}
      }
      current = await read('/api/community', team ? '' : did);
      if (serial !== requestId) return;
      if (!team || wallet.height === current.chain?.height) break;
    }
    const checked = team ? checkTeam(wallet,current) : checkWallet(wallet,current,did);
    if (silent && document.querySelector('dialog[open]')) {
      if (checked.did === summary?.did) return;
      location.reload();
      return;
    }
    retryRead = false;
    summary = checked;
    state = current;
    $('account').hidden = team;
    if (team) {
      text('team-profile',summary.name);
      text('network','团队测试链 · xctest2');
      $('start-send').disabled = BigInt(summary.available) === 0n;
    } else {
      $('identity').replaceChildren(...state.identities.map(i => new Option(i.name, i.did, false, i.did === state.did)));
      text('network','本机隔离链');
    }
    text('unit','测试币');
    text('height','区块 #' + summary.height.toLocaleString('en-US'));
    $('height').hidden = false;
    $('mask').disabled = $('show-address').disabled = $('estimate').disabled = false;
    showAmounts();
    showOrders();
    status('已更新 ' + new Date().toLocaleTimeString('zh-CN',{hour12:false}) +
      (team ? ' · 每 5 秒自动核对。' : ' · 重启服务后，本机账户和订单重置。'),'ready');
  } catch (error) {
    if (serial !== requestId) return;
    retryRead = error.status === 503;
    if (silent && document.querySelector('dialog[open]')) return;
    clearView();
    text('meta','未能核实当前余额');
    $('reset-identity').hidden = team || teamEntry || !did;
    if (team) text('team-profile','');
    status(team || teamEntry ? '团队账户或链上状态待核实，已暂停转账，稍后自动重试。' :
      retryRead ? '钱包服务暂时不可用，稍后自动重试。' :
      '暂时无法核对账户，请刷新。若服务已重启，请重新选择身份。','error');
  } finally {
    if (serial === requestId) {
      $('refresh').disabled = $('identity').disabled = false;
      schedule();
    }
  }
}
function selected() {
  if (team || teamEntry) return '';
  try { return sessionStorage.getItem('demo-did') || ''; } catch { return ''; }
}
function switchIdentity(did) {
  if (team || teamEntry) return;
  try { if (did) sessionStorage.setItem('demo-did',did); else sessionStorage.removeItem('demo-did'); }
  catch { clearView(); status('当前浏览器无法保存测试身份。','error'); return; }
  load(did);
}
$('identity').onchange = () => switchIdentity($('identity').value);
$('reset-identity').onclick = () => switchIdentity('');
$('refresh').onclick = () => { load(selected()); detect(); };
$('mask').onclick = () => {
  hidden = !hidden;
  try { sessionStorage.setItem('web3ai.hideAmount',hidden ? '1' : '0'); } catch {}
  showAmounts();
  showOrders();
};
for (const button of document.querySelectorAll('[data-side]')) button.onclick = () => {
  side = button.dataset.side;
  for (const b of document.querySelectorAll('[data-side]')) b.setAttribute('aria-pressed',String(button === b));
  showOrders();
};
for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close();
$('show-address').onclick = () => {
  if (!summary) return;
  text('copy-feedback','');
  text('address-owner',team ? summary.name + ' · 团队测试链 xctest2 · P2PQH' : $('identity').selectedOptions[0].textContent + ' · 本机隔离链');
  $('market-info').open = false;
  text('market-address',summary.marketAddress ?? '');
  text('address',summary.address);
  $('details').showModal();
};
async function copyAddress(value, label) {
  if (!value) return;
  try { await navigator.clipboard.writeText(value); text('copy-feedback','已复制' + label); }
  catch { text('copy-feedback','浏览器未允许复制，请手动选择上方地址。'); }
}
$('copy-address').onclick = () => copyAddress(summary?.address,team ? '普通收款地址' : '本机地址');
$('copy-market').onclick = () => copyAddress(summary?.marketAddress,'市场账户地址');
function estimate() {
  if (!state) return;
  const out = $('quote');
  out.replaceChildren();
  const chain = state.chain;
  try {
    const values = quote(parseCoins($('price').value), chain);
    for (const [label,value] of [['备款费',chain.fundingFee],['锁款费',chain.lockFee],['结算费',chain.settleFee],
      ['卖家佣金',chain.commission],['卖家净收',values.net],['买家总支出',values.total]]) {
      const row = element('div','');
      row.append(element('span',label),element('b',coinText(value)));
      out.append(row);
    }
  } catch (err) { out.append(element('span',err.message,'invalid')); }
}
$('estimate').onclick = () => {
  if (!state) return;
  const chain = state.chain;
  try {
    text('range','标价范围 ' + coinText(chain.minimum) + ' 至 ' + coinText(chain.maximum));
    $('price').value = coins(state.listings.find(l => l.active !== false)?.price || chain.minimum);
    estimate();
  } catch {
    $('price').value = '';
    text('range','');
    $('quote').replaceChildren(element('span','无法核对当前标价，请刷新钱包后重试。','invalid'));
  }
  $('pricing').showModal();
  $('price').select();
};
$('price').oninput = estimate;

// Only verify the extension version and local gateway, then open its own page.
function ask(action) {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null),2500);
    try {
      chrome.runtime.sendMessage(extensionId,{action}, response => {
        clearTimeout(timer);
        resolve(chrome.runtime.lastError ? null : response);
      });
    } catch { clearTimeout(timer); resolve(null); }
  });
}
let lastProbe = 0;
async function detect() {
  const id = ++lastProbe;
  const reply = await ask('web3ai.version');
  if (id !== lastProbe) return;
  const installed = reply?.version === '1.2.0';
  const gateway = installed && await ask('web3ai.local');
  if (id !== lastProbe) return;
  const ok = gateway?.gateway === 'xctest2-local-r9';
  $('launch').hidden = !ok;
  $('download').hidden = ok;
  text('extension-state',ok ? '已安装' : installed ? '需要更新' : '未检测到');
  $('extension-state').classList.toggle('ready',ok);
  text('extension-info',ok ? '已检测到 R9 联调版。需启动本机钱包服务，密码仅在插件内输入。' :
    installed ? '当前为旧联调版。请先备份钱包，再更新原目录并重新加载扩展。' :
      '请在同一台电脑的 Chrome 中加载联调版。');
}
$('launch').onclick = async () => {
  $('launch').disabled = true;
  const reply = await ask('web3ai.open');
  $('launch').disabled = false;
  if (!reply?.opened) {
    await detect();
    text('extension-info','未能打开，请在 Chrome 中检查扩展是否已启用。');
  }
};
$('instructions').onclick = () => $('guide').showModal();
$('redetect').onclick = () => { $('guide').close(); detect(); };
text('checksum', zipSHA256);
window.addEventListener('pageshow', e => { if (e.persisted) { load(selected()); detect(); } });
window.addEventListener('focus',detect);
document.addEventListener('visibilitychange',refreshTeam);
window.addEventListener('online',refreshTeam);
load(selected());
detect();
