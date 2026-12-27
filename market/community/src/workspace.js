// Shared by the data tools, marketplace, wallet and node status page.
(() => {
  const root = document.querySelector('[data-ws-page]');
  const page = root.dataset.wsPage;
  const port = globalThis.location?.port;
  const team = page === 'distill' ? port === '4797' && root.dataset.marketPort === '4197' : port === '4197';
  const distill = team ? 'http://127.0.0.1:4797/' : 'http://127.0.0.1:4789/';
  const market = page === 'distill'
    ? 'http://127.0.0.1:' + (team ? '4197' : root.dataset.marketPort === '4178' ? '4178' : '4173')
    : '';
  const paths = {
    menu: 'M3 6h18M3 12h18M3 18h18',
    close: 'M5 5l14 14M19 5 5 19',
    tools: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 17.5h7M17.5 14v7',
    arrow: 'm6 9 6 6 6-6',
    distill: 'm3 4 7 9v7l4-2v-5l7-9zM7 8h10',
    assess: 'M7 3h10l3 3v15H4V3zM8 16v-3m4 3V8m4 8v-6',
    market: 'M3 9l2-6h14l2 6a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0ZM5 12v9h14v-9m-9 9v-6h4v6',
    wallet: 'M19 8V4L5 6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1V9a1 1 0 0 0-1-1H3m18 4h-5a2 2 0 1 0 0 4h5',
    chain: 'm10 13 4-4m-4-1 3-3a4.25 4.25 0 0 1 6 6l-3 3M8 10l-3 3a4.25 4.25 0 0 0 6 6l3-3',
  };
  const icon = key => '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + paths[key] + '"/></svg>';
  const link = (key, label, href) => '<a data-ws="' + key + '" href="' + href + '"' +
    (page === key ? ' aria-current="page"' : '') + '>' + icon(key) + label + '</a>';
  const brand = '<strong class="ws-logo"><svg viewBox="0 0 32 32" aria-hidden="true">' +
    '<path d="M2 9 16 2l14 7-14 7Z" fill="#95c6ff"/><path d="m2 14 14 7 14-7v4l-14 7-14-7Z" fill="#579bff"/>' +
    '<path d="m2 21 14 7 14-7v4l-14 7-14-7Z" fill="#3979ec"/></svg>Web3AI</strong>';
  root.innerHTML = '<div class="ws-mobile"><button type="button" aria-label="打开导航" data-ws-open aria-controls="ws-panel" aria-expanded="false">' +
    icon('menu') + '</button>' + brand + '</div><div class="ws-shade" aria-hidden="true"></div>' +
    '<div class="workspace-bar" id="ws-panel" role="navigation" aria-label="Web3AI 工作台">' +
    '<div class="ws-head">' + brand + '<button type="button" aria-label="关闭导航" data-ws-close>' + icon('close') + '</button></div>' +
    '<div class="ws-group"><button type="button" aria-expanded="true" aria-controls="ws-tools">' + icon('tools') + '数据工具' + icon('arrow') + '</button>' +
    '<div id="ws-tools">' + link('distill', '数据提炼', page === 'distill' ? '/' : distill) +
    link('assess', '数据评估', market + '/#assess') + '</div></div>' +
    link('market', '数据市场', market + '/') + link('wallet', '我的钱包', market + '/wallet.html') +
    link('chain', 'xChain', market + '/chain.html') + '</div>';

  const panel = root.querySelector('.workspace-bar');
  const open = root.querySelector('[data-ws-open]');
  const close = root.querySelector('[data-ws-close]');
  const tools = root.querySelector('#ws-tools');
  const group = root.querySelector('.ws-group button');
  const mobile = matchMedia('(max-width: 840px)');
  function expand(show) {
    tools.hidden = !show;
    group.setAttribute('aria-expanded', String(show));
  }
  group.addEventListener('click', () => expand(tools.hidden));
  // Contextual assessments and history changes can activate a collapsed item.
  new MutationObserver(() => {
    if (tools.querySelector('[aria-current=page]')) expand(true);
  }).observe(tools, { subtree: true, attributes: true, attributeFilter: ['aria-current'] });

  function drawer(show) {
    if (!show && !root.classList.contains('ws-open')) return;
    root.classList.toggle('ws-open', show);
    open.setAttribute('aria-expanded', String(show));
    if (show) {
      expand(true);
      close.focus();
    } else if (mobile.matches) {
      open.focus({ preventScroll: true });
    }
  }
  open.addEventListener('click', () => drawer(true));
  close.addEventListener('click', () => drawer(false));
  root.querySelector('.ws-shade').addEventListener('click', () => drawer(false));
  panel.addEventListener('click', event => {
    if (event.target.closest('a')) drawer(false);
  });
  panel.addEventListener('keydown', event => {
    if (!root.classList.contains('ws-open')) return;
    if (event.key === 'Escape') drawer(false);
    if (event.key !== 'Tab') return;
    const last = panel.querySelector('[data-ws=chain]');
    if ((event.shiftKey && event.target === close) || (!event.shiftKey && event.target === last)) {
      event.preventDefault();
      (event.shiftKey ? last : close).focus();
    }
  });
  mobile.addEventListener('change', () => drawer(false));
  window.addEventListener('pageshow', () => drawer(false));
})();
