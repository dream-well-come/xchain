// 简化版保留市场、交易和一次性 MindPack 交接。旧的评估书签只打开市场。
export function marketRoute(doc, win) {
  const entries = [...doc.querySelectorAll('a[data-ws="market"]')];
  if (!entries.length) return;
  const clearHash = () => win.history.replaceState(null, '', win.location.pathname + win.location.search);
  function show() {
    if (win.location.hash === '#assess') clearHash();
    doc.title = '数据市场 · Web3AI';
    for (const entry of entries) entry.setAttribute('aria-current', 'page');
  }
  function listen(go, options) {
    for (const entry of entries) entry.addEventListener('click', e => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      e.preventDefault();
      go('market', false);
    }, options);
    win.addEventListener('hashchange', () => {
      if (win.location.hash === '#assess') {
        clearHash();
        go('market', false);
      }
    }, options);
  }
  function startTab() {
    const hash = win.location.hash;
    if (hash === '#trades' || hash === '#assess') clearHash();
    return hash === '#trades' ? 'trades' : 'plaza';
  }
  return { listen, show, startTab };
}
