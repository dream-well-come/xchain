import { walletBuilds } from './wallet-release.js';
import { coinText } from './coins.js';
import { esc } from './ui.js';

const build = walletBuilds.isolated;
export const pluginEntry = location.origin === 'http://127.0.0.1:4179';
let current, busy = false;
const actions = new Set(['connect','signMessage','fundOrder','signLock','signRefund']);
const missing = '请使用 Chrome 打开此页面，加载解压后的隔离链插件 2.1.0，再重新连接。';

async function wallet(action, params) {
  if (!pluginEntry || !actions.has(action) || self !== top) throw Error('请从本机数据市场打开插件');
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
  if (response.ok !== true) throw Error(response.error?.message || '插件未授权此次请求');
  if (!response.result || (action === 'connect' && !params.registration && response.result.network !== 'xctest2'))
    throw Error('插件网络或返回结果不符');
  return response.result;
}

export async function approve(prompt, actor) {
  if (busy || !current || current.chain.guest || actor !== current.did || !prompt ||
      !['signMessage','fundOrder','signLock','signRefund'].includes(prompt.action) ||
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
  let next = await post('connect',{snapshot});
  const sign = next.prompt;
  if (sign?.action !== 'signMessage' || sign.params.purpose !== 'session') throw Error('登录请求无效');
  status.textContent = '请在插件中确认登录签名。此操作不支付资金。';
  next = await post('authorize',{id:sign.id,result:await wallet(sign.action,sign.params)});
  if (next.prompt) {
    const create = next.prompt;
    if (snapshot.did || create.action !== 'connect' || !create.params.registration) throw Error('身份登记请求无效');
    status.textContent = '请确认在隔离链登记 DID。凭证和手续费由测试环境提供。';
    next = await post('authorize',{id:create.id,result:await wallet(create.action,create.params)});
  }
  const connected = await wallet('connect',{});
  if (!next.did || next.did !== connected.did || snapshot.address !== connected.address) {
    await post('logout',{});
    throw Error('钱包身份已变化，请重新连接');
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
    '<small>xChain Wallet 2.1.0 · 本机隔离链</small>' +
    (guest ? '<p>使用 Chrome 插件授权 DID。私钥和口令留在插件中，每笔交易由你单独确认。</p>'+
      '<p>首次登记可领取 1 测试币。隔离链重启后，身份、订单和余额会清空。</p>'+
      '<details><summary>安装插件</summary><p>下载并解压插件。在 Chrome 的扩展程序管理页开启开发者模式，选择「加载已解压的扩展程序」，选中含 manifest.json 的目录。</p>'+
      '<p>插件 ID<br><code>'+build.id+'</code></p><p>SHA-256<br><code>'+build.sha256+'</code></p></details>' :
      '<h3>协议可用余额 · '+coinText(current.chain.protocolBalance)+'</h3><div>当前 DID</div><code>'+esc(current.did)+'</code>'+
      '<p>完整余额、转账和收款码请在 Chrome 工具栏的 xChain Wallet 中查看。断开社区登录后，插件中的网站权限仍可单独管理。</p>')+
    '<p role="status" aria-live="polite"></p><footer class="row">'+
    (guest ? '<a class="soft" href="/wallet-extension.zip" download>下载插件</a><button type="button" class="primary" data-connect-now>连接并授权 DID</button>' :
      '<button type="button" class="outline" data-disconnect>断开连接</button>')+'</footer></form>';
  const button = modal.querySelector('[type=button]');
  const status = modal.querySelector('[role=status]');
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
      if (guest) await login(status); else await post('logout',{});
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
  if (!state.chain?.plugin || !pluginEntry) throw Error('请核对隔离链插件服务');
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
if (pluginEntry) document.addEventListener('click',event => {
  if (event.target.closest('[data-wallet-connect]')) showWallet();
});
