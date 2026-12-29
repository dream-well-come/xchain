// 独立社区和工作台共用评估书签。钱包交易入口只消费一次，工具交接由接收端处理。
export function marketRoute(doc, win) {
  const entries = [...doc.querySelectorAll('a[data-ws="market"]')];
  const embedded = entries.length > 0;
  if (!embedded && !doc.querySelector?.('#community')) return;
  function setHash(hash, replace) {
    if (win.location.hash === hash) return;
    win.history[replace ? 'replaceState' : 'pushState'](null, '', win.location.pathname + win.location.search + hash);
  }
  function show(tab, replace = false) {
    if (!win.location.hash || win.location.hash === '#assess') setHash(tab === 'assess' ? '#assess' : '', replace);
    if (embedded) doc.title = (tab === 'assess' ? '数据评估' : '数据市场') + ' · Web3AI';
    for (const entry of entries) entry.setAttribute('aria-current', 'page');
  }
  function listen(go, options) {
    for (const entry of entries) entry.addEventListener('click', e => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      e.preventDefault();
      go('market', false);
    }, options);
    win.addEventListener('hashchange', () => {
      if (!win.location.hash) go('market', true);
      else if (['#assess', '#trades'].includes(win.location.hash)) go(startTab(), true);
    }, options);
  }
  function startTab() {
    if (win.location.hash === '#trades') {
      setHash('', true);
      return 'trades';
    }
    return win.location.hash === '#assess' ? 'assess' : 'plaza';
  }
  return { embedded, listen, show, startTab };
}
