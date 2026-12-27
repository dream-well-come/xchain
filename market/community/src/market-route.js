// 仅由统一工作台入口启用。评估内容、来源和身份始终留在页面内存里。
export function marketRoute(doc, win) {
  const entries = [...doc.querySelectorAll('a[data-ws="market"],a[data-ws="assess"]')];
  if (!entries.some(a => a.dataset.ws === 'assess')) return;
  const current = () => win.location.hash === '#assess' ? 'assess' : 'market';
  function show(tab, replace = false) {
    const assessing = tab === 'assess';
    const key = assessing ? 'assess' : 'market';
    // 初次挂载时保留 #handoff=...，由交接流程读取并清除一次性凭证。
    if (current() !== key) {
      const url = win.location.pathname + win.location.search + (assessing ? '#assess' : '');
      win.history[replace ? 'replaceState' : 'pushState'](null, '', url);
    }
    doc.body.classList.toggle('workspace-assessing', assessing);
    doc.title = (assessing ? '数据评估' : '数据市场') + ' · Web3AI';
    for (const a of entries) {
      a.classList.remove('active');
      if (a.dataset.ws === key) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
  }
  function listen(go, options) {
    for (const a of entries) a.addEventListener('click', e => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      e.preventDefault();
      go(a.dataset.ws, false);
    }, options);
    win.addEventListener('hashchange', () => go(current(), true), options);
  }
  // 从钱包一次性跳到当前身份的交易。保留市场原有的页内历史规则。
  function startTab() {
    if (win.location.hash === '#trades') {
      win.history.replaceState(null, '', win.location.pathname + win.location.search);
      return 'trades';
    }
    return current() === 'assess' ? 'assess' : 'plaza';
  }
  return { current, listen, show, startTab };
}
