import { resale } from './rights.js';
import { esc } from './ui.js';

export function rightsView(s, fingerprint, did = s.did) {
  const rights = resale(s, fingerprint, did);
  return {
    blocked: Boolean(rights?.blocked),
    html: rights ? `<div class="notice" role="status">上游授权 · ${esc(rights.message)}</div>` : '',
  };
}

export function updateRights(form, s) {
  const { html, blocked } = rightsView(s, form.elements.fingerprint.value);
  const notice = form.querySelector('[data-rights]');
  notice.innerHTML = html;
  notice.hidden = !html;
  form.querySelector('footer .primary').disabled = blocked;
}
