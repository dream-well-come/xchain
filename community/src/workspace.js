// Community and chain status share the rail. MindPack opens in its own document.
(() => {
  const root = document.querySelector('[data-ws-page]');
  if (!root) return;
  const page = root.dataset.wsPage;
  const paths = {
    menu: 'M3 6h18M3 12h18M3 18h18',
    close: 'M5 5l14 14M19 5 5 19',
    market: 'M3 9l2-6h14l2 6a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0ZM5 12v9h14v-9m-9 9v-6h4v6',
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
    link('market', '数据市场', '/') + link('chain', 'xChain', '/chain.html') + '</div>';

  const panel = root.querySelector('.workspace-bar');
  const open = root.querySelector('[data-ws-open]');
  const close = root.querySelector('[data-ws-close]');
  const mobile = matchMedia('(max-width: 840px)');
  function drawer(show) {
    if (!show && !root.classList.contains('ws-open')) return;
    root.classList.toggle('ws-open', show);
    open.setAttribute('aria-expanded', String(show));
    if (show) {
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
