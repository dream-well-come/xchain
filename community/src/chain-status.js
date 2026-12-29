const message = document.querySelector('#chain-message');
const mode = document.querySelector('#chain-mode');
const height = document.querySelector('#chain-height');
const refresh = document.querySelector('#refresh-chain');
const interval = document.querySelector('#chain-interval');
const lastSuccess = document.querySelector('#chain-time');
const note = document.querySelector('#chain-note');
const teamEntry = location.origin === 'http://127.0.0.1:4197';
const sharedEntry = location.origin === 'http://127.0.0.1:4178';
let teamPlugin = location.protocol === 'https:';
if (teamEntry) document.getElementById('chain-profile').hidden = false;
const preference = 'web3ai.chain.refreshSeconds';
let timer;
let failed = false;
let busy = false;

try {
  const saved = localStorage.getItem(preference);
  if ([...interval.options].some(option => option.value === saved)) interval.value = saved;
} catch { /* 隐私模式下只在本页保存。 */ }

function schedule() {
  clearTimeout(timer);
  const seconds = Number(interval.value);
  if (failed) {
    const hint = teamPlugin ? '请检查团队测试链连接和钱包服务。' : teamEntry ? '请检查团队测试链连接及本机登录状态。' : '请检查本机社区服务和节点。';
    note.textContent = hint + (seconds ? '将在 ' + seconds + ' 秒后自动重试。' : '恢复后点击「刷新状态」。');
  }
  if (!busy && !document.hidden && seconds) timer = setTimeout(loadStatus, seconds * 1000);
}

async function loadStatus() {
  if (busy) return;
  clearTimeout(timer);
  busy = refresh.disabled = true;
  if (failed) {
    message.dataset.state = 'pending';
    message.textContent = '正在重新连接…';
    note.textContent = '';
  }
  try {
    const response = await fetch('/api/chain-status', { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (response.status === 401 && teamEntry) location.replace('/login.html');
    if (!response.ok) throw new Error();
    const status = await response.json();
    if (sharedEntry && status.mode === 'xctest2') teamPlugin = true;
    if ((teamEntry || teamPlugin) && status.mode !== 'xctest2') throw new Error();
    if (teamPlugin && status.height < 2073) throw new Error();
    const demo = status.mode === 'demo';
    if (demo ? status.height !== null : !['isolated', 'xctest2'].includes(status.mode) ||
        !Number.isSafeInteger(status.height) || status.height < 0) throw new Error();
    mode.textContent = teamEntry || teamPlugin ? '团队测试链 xctest2' : demo ? '本地演示' : status.mode === 'isolated' ? '本机隔离链' : 'xctest2 测试链';
    height.textContent = demo ? '—' : status.height.toLocaleString('zh-CN');
    message.dataset.state = demo ? 'demo' : 'online';
    message.textContent = demo ? '演示服务可用，未连接节点。' : failed ? '节点连接已恢复' : '节点已连接';
    note.textContent = demo ? '演示订单使用模拟回执。' : status.mode === 'isolated'
      ? '当前仅使用本机测试币。重启服务后，测试订单和链上记录将重置。'
      : '这里显示节点报告的当前高度。请在交易详情中核对实际结算状态。';
    const now = new Date();
    lastSuccess.dateTime = now.toISOString();
    lastSuccess.textContent = now.toLocaleTimeString('zh-CN', { hour12: false });
    failed = false;
  } catch {
    failed = true;
    message.dataset.state = 'offline';
    message.textContent = '无法读取节点状态';
    mode.textContent = height.textContent = '—';
  } finally {
    busy = refresh.disabled = false;
    schedule();
  }
}

interval.addEventListener('change', () => {
  try { localStorage.setItem(preference, interval.value); } catch { /* 保留当前选择。 */ }
  schedule();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(timer);
  else if (interval.value !== '0') loadStatus();
});
refresh.addEventListener('click', loadStatus);
loadStatus();
