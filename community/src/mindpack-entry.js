const localTool = 'http://127.0.0.1:4789';
let market, tools, allowOnce;

export function isSite(url) {
  return typeof url === 'string' && url.length <= 261 && !url.endsWith('.localhost') &&
    !['https://wallet.xchain-team.workers.dev', 'https://faucet.xchain-team.workers.dev'].includes(url) &&
    /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(url) &&
    // Node 24 的纯 ASCII 快速路径会接受部分无效的 xn-- 标签。
    // IDNA 将 U+3002 当作域名分隔符，仅在校验时使用，授权仍严格比较原始来源。
    URL.canParse(url.includes('xn--') ? url.replaceAll('.', '\u3002') : url) && new URL(url).origin === url;
}

// Only the same-origin site configuration can enable one-time prompts.
export function configureTools({ origin, toolOrigins, allowUserTools }) {
  if (market || location.protocol !== 'https:' || origin !== location.origin || !isSite(origin) ||
      !Array.isArray(toolOrigins) || toolOrigins.some(url => url !== localTool &&
        (url === origin || !isSite(url)))) throw Error('社区工具来源配置无效');
  market = origin;
  tools = new Set(toolOrigins);
  allowOnce = allowUserTools === true;
}

export function canAskForTool(marketOrigin, tool) {
  return allowOnce === true && marketOrigin === market && tool !== market && isSite(tool) && !tools.has(tool);
}

export function handoffOrigin(marketOrigin, selected) {
  if (market && marketOrigin === market) {
    const tool = selected ?? localTool;
    return tools.has(tool) ? tool : '';
  }
  return selected == null ? mindPackOrigin(marketOrigin) : '';
}

export function mindPackOrigin(marketOrigin) {
  if (market && marketOrigin === market && tools.has(localTool)) return localTool;
  switch (marketOrigin) {
    case 'http://127.0.0.1:4173':
    case 'http://127.0.0.1:4178': return 'http://127.0.0.1:4789';
    case 'http://127.0.0.1:4179': return 'http://127.0.0.1:4788';
    case 'http://127.0.0.1:4197': return 'http://127.0.0.1:4797';
    default: return '';
  }
}

export function mindPackLink(marketOrigin = globalThis.location?.origin) {
  const target = mindPackOrigin(marketOrigin);
  if (!target) return '';
  return `<a href="${target}/" data-mindpack-entry target="_blank" rel="noopener noreferrer" title="在新标签页打开 MindPack">MindPack<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.6" aria-hidden="true"><path d="M4 12l8-8M5 4h7v7"/></svg></a>`;
}
