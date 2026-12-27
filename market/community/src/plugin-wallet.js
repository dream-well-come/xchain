import { walletBuilds } from './wallet-release.js';
import { coinText } from './coins.js';
import { esc } from './ui.js';

// The old local fixture also uses 4178. Do not enable its team extension
// until the market confirms plugin mode and the corresponding network.
export const teamPluginOrigin = location.origin === 'http://127.0.0.1:4178';
const isolatedOrigin = location.origin === 'http://127.0.0.1:4179';
export let pluginEntry = isolatedOrigin;
const build = teamPluginOrigin ? walletBuilds.team : walletBuilds.isolated;
const network = teamPluginOrigin ? '团队测试链' : '本机隔离链';
const funding = teamPluginOrigin ? 'signFunding' : 'fundOrder';
const actions = new Set(['connect','signMessage',funding,'signLock','signRefund']);
if (teamPluginOrigin) actions.add('openRegistration');
const version = teamPluginOrigin ? '2.2.1' : '2.1.0';
const missing = '请使用 Chrome 打开此页面，加载解压后的' + network + '插件 ' + version + '，再重新连接。';
let current, busy = false;

async function wallet(action, params) {
  if (!pluginEntry || !current?.chain?.plugin || !actions.has(action) || self !== top)
    throw Error('请从本机数据市场打开对应网络的插件');
  const runtime = globalThis.chrome?.runtime;
  if (!runtime?.sendMessage) throw Error(missing);
  const id = crypto.randomUUID().replaceAll('-','');
  const message = {v:1,id,network:'xctest2',action,params};
  let timer, response;
  try {
    response = await Promise.race([
      runtime.sendMessage(build.id,message).catch(() => { throw Error(missing); }),
      new Promise((_,reject) => { timer = setTimeout(() => reject(Error('等待插件确认超时，请核对操作状态')),180000); })
    ]);
  } finally { clearTimeout(timer); }
  if (response?.v !== 1 || response.id !== id) throw Error('插件响应不匹配，请核对原操作');
  if (response.ok !== true) {
    const loginOnly = (action === 'connect' && !params.registration) ||
      (action === 'signMessage' && params.purpose === 'session');
    if (loginOnly && response.error?.code === 'UNAVAILABLE')
      throw Error('钱包服务暂时无法核实登录，请稍后重新连接。');
    throw Error(response.error?.message || '插件未授权此次请求');
  }
  if (!response.result || (action === 'connect' && !params.registration && response.result.network !== 'xctest2'))
    throw Error('插件网络或返回结果不符');
  return response.result;
}

export async function approve(prompt, actor, transferAction) {
  const allowed = transferAction === 'lock' ? [funding,'signLock'] :
    transferAction === 'refund' ? ['signRefund'] :
    transferAction === 'seal' || !transferAction ? ['signMessage'] : [];
  if (busy || !current || current.chain.guest || actor !== current.did || !prompt ||
      !allowed.includes(prompt.action) ||
      (prompt.action === 'signMessage' && prompt.params?.purpose === 'session'))
    throw Error('请核对当前身份和待确认请求');
  busy = true;
  try {
    const result = await wallet(prompt.action,prompt.params);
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

async function login(status) {
  status.textContent = '请在插件中核对网站来源并连接钱包。';
  const snapshot = await wallet('connect',{});
  if (teamPluginOrigin && snapshot.status === 'pending') {
    status.textContent = '身份交易等待团队链确认。请等出块后重新连接，无需再次领币或登记。';
    return false;
  }
  let next = await post('connect',{snapshot});
  const sign = next.prompt;
  if (sign?.action !== 'signMessage' || sign.params.purpose !== 'session') throw Error('登录请求无效');
  status.textContent = '请在插件中确认登录签名。此操作不支付资金。';
  next = await post('authorize',{id:sign.id,result:await wallet(sign.action,sign.params)});
  if (next.registrationRequired === true) {
    if (!teamPluginOrigin || snapshot.did || snapshot.status !== 'unregistered' || next.amount !== 150000 ||
        !/^xctesttwo:[a-z0-9]{61}$/.test(next.address)) throw Error('登记准备信息不符，请重新连接');
    status.textContent = '登录签名已通过，尚未登记 DID。打开钱包领取测试币，已有余额可以直接继续登记。';
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'soft';
    open.textContent = '去钱包领币或登记';
    const note = document.createElement('small');
    note.textContent = '登记款到账后请在这里重新连接，单独确认 DID 登记。已提交的交易请等区块确认，勿重复支付。';
    open.onclick = async () => {
      if (busy || open.disabled) return;
      open.disabled = true;
      try {
        const result = await wallet('openRegistration',{});
        if (result.opened !== true) throw Error();
      } catch {
        note.textContent = '请在 Chrome 工具栏打开钱包，选择「领取测试币与登记 DID」。旧版请先备份，再升级到 2.2.1。';
      } finally { open.disabled = false; }
    };
    status.append(open,note);
    return false;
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
    if (!teamPluginOrigin || !/^[0-9a-f]{64}$/.test(next.txId)) throw Error('登记状态待核实，请勿重复签名');
    status.textContent = 'DID 登记已提交，等待团队链出块。确认后请重新连接，无需重复登记。登记交易号 ' + next.txId;
    return false;
  }
  // The server has already issued its session cookie. Revoke it even if
  // the final wallet check throws, e.g. when the team node is syncing.
  try {
    const connected = await wallet('connect',{});
    if (!next.did || next.did !== connected.did || snapshot.address !== connected.address)
      throw Error('钱包身份已变化，请重新连接');
    return true;
  } catch (err) {
    try { await post('logout',{}); }
    catch { throw Error('登录复核失败，无法确认会话已断开。请刷新页面核对当前身份。'); }
    throw err;
  }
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
    '<small>xChain Wallet '+version+' · '+network+'</small>' +
    (guest ? '<p>使用 Chrome 插件授权 DID。私钥和口令留在插件中，每笔交易由你单独确认。</p>'+
      (teamPluginOrigin
        ? '<p>首次使用可以直接领取团队测试币，无需人工分配。登记 DID 需要 0.0015 测试币及转账手续费。已有 DID 只需签名登录。</p>'
        : '<p>首次登记可领取 1 测试币。隔离链重启后，身份、订单和余额会清空。</p>')+
      '<details><summary>安装插件</summary><p>下载并解压插件。在 Chrome 的扩展程序管理页开启开发者模式，选择「加载已解压的扩展程序」，选中含 manifest.json 的目录。</p>'+
      (teamPluginOrigin ? '<p>已有旧版请先下载加密备份，保留原资料。官方 Team 独立版不支持网页授权。</p>' : '')+'<p>插件 ID<br><code>'+build.id+'</code></p><p>SHA-256<br><code>'+build.sha256+'</code></p></details>' :
      '<div class="row"><b>当前 DID</b><button type="button" class="link" data-copy-did>复制 DID</button></div>'+
      '<code data-current-did>'+esc(current.did)+'</code>'+
      '<small>本次登录自签名授权成功起有效 1 小时，刷新不会延长。</small>'+
      '<h3>协议可用余额 · '+coinText(current.chain.protocolBalance)+'</h3>'+
      (teamPluginOrigin ? '<p>本页仅显示协议账户可用金额。团队订单需单独预分配，普通地址余额不能直接用于新单备款。</p>' : '')+
      '<p>请在 Chrome 工具栏打开 xChain Wallet 查看总余额、转账或收款。'+
      (teamPluginOrigin ? '领取测试币请点插件首页的「领取测试币」。' : '')+
      '断开社区登录后，插件中的网站权限仍可单独管理。</p>')+
    '<p role="status" aria-live="polite"></p><footer class="row">'+
    (guest ? '<a class="soft" href="/wallet-extension.zip" download>下载插件</a><button type="button" class="primary" data-connect-now>连接并授权 DID</button>' :
      '<button type="button" class="outline" data-disconnect>断开连接</button>')+'</footer></form>';
  const button = modal.querySelector(guest ? '[data-connect-now]' : '[data-disconnect]');
  const status = modal.querySelector('[role=status]');
  if (!guest) {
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
  modal.addEventListener('close', () => modal.remove(), {once:true});
  button.onclick = async () => {
    if (busy) return;
    busy = button.disabled = true;
    try {
      if (guest) {
        if (!await login(status)) {
          button.textContent = '确认后重新连接';
          return;
        }
      } else await post('logout',{});
      if (guest && preserveDraft) {
        await preserveDraft();
        modal.close();
      } else location.reload();
    } catch (e) {
      status.textContent = e.message;
    } finally { busy = button.disabled = false; }
  };
  document.querySelector('#community').append(modal);
  modal.showModal();
}
export function useWallet(state) {
  const chain = state.chain;
  if (chain?.plugin !== true || !(teamPluginOrigin || isolatedOrigin) ||
      chain.team !== teamPluginOrigin || chain.isolated !== isolatedOrigin ||
      (teamPluginOrigin && (!Number.isSafeInteger(chain.height) || chain.height < 2073)))
    throw Error('数据市场和插件网络不匹配，请核对本机服务');
  pluginEntry = true;
  if (current && current.did !== state.did && !busy) {
    location.reload();
    throw Error('钱包身份已变更');
  }
  current = state;
  if (location.hash === '#wallet') {
    history.replaceState(null,'',location.pathname);
    showWallet();
  }
}
if (teamPluginOrigin || isolatedOrigin) document.addEventListener('click',event => {
  if (event.target.closest('[data-wallet-connect]')) showWallet();
});
