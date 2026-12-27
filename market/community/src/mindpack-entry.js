// Only the paired local tool may receive a handoff channel. Its origin is never
// taken from a query parameter, a fragment or another window's message.
export function mindPackOrigin(marketOrigin) {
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
