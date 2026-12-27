import { models, languageModels } from './match.js';
import { marketCoins, parseCoins, coinPattern } from './coins.js';

const paths = {
  assess: 'M4 20h16M6 16v-5m6 5V4m6 12V8',
  plaza: 'M3 3h7v7H3zM14 3h7v7h-7zM14 14h7v7h-7zM3 14h7v7H3z',
  demands: 'M3 11v3l14 5V5L3 10zM6 15l2 6h3l-2-5M21 9v6',
  trades: 'M4 7h16m-5-5 5 5-5 5M20 17H4m5-5-5 5 5 5',
  refresh: 'M20 10a8 8 0 1 0-.4 5M20 4v6h-6',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0zm-2 5 6 6',
  plus: 'M12 5v14M5 12h14', down: 'm6 9 6 6 6-6', arrow: 'm9 5 7 7-7 7', close: 'M6 6l12 12m0-12L6 18',
  retail: 'M4 10v10h16V10M2 9l2-6h16l2 6q-2.5 5-5 0-2.5 5-5 0-2.5 5-5 0-2.5 5-5 0Z M9 20v-5h6v5',
  text: 'M5 3h14q2 0 2 2v11q0 2-2 2h-9l-6 4v-4q-1-1-1-2V5q0-2 2-2ZM7 8h10M7 13h6',
  flow: 'M9 12a4 4 0 1 1 .01 0M2 21v-1a7 5 0 0 1 14 0v1M16 4a4 4 0 0 1 0 8m2 4q4 0 4 5',
  report: 'M5 2h10l5 5v15H5ZM14 2v6h6M9 17v-3m3 3v-6m3 6v-4',
  stream: 'M2 12h5l3-9 4 18 3-9h5',
  photo: 'M3 3h18v18H3zM3 17l5-5 4 4 4-5 5 5M10 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0',
  data: 'M3 6a9 4 0 1 1 18 0 9 4 0 1 1-18 0M3 6v12a9 4 0 0 0 18 0V6M3 12a9 4 0 0 0 18 0',
  clock: 'M12 22a10 10 0 1 1 .01 0M12 6v6l4 2',
};

function icon(key) {
  return `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[key]}"/></svg>`;
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

const nameOf = (s, did) => esc(s.identities.find(i => i.did === did)?.name || did);
const money = value => marketCoins(value) + ' 测试币';
export function coinHint(value) {
  try {
    if (value) parseCoins(value);
    return '最多 8 位小数';
  } catch (err) { return err.message; }
}
export function amountField(key, label, units, placeholder) {
  const value = units == null || units === '' ? '' : marketCoins(units);
  return `<label>${label}（测试币）<input name="${key}" value="${value}" data-coin-input
    inputmode="decimal" pattern="${coinPattern}" title="请填写测试币金额，最多 8 位小数"
    ${placeholder ? '' : 'required'} placeholder="${placeholder || '输入金额'}"><small data-coins>${coinHint(value)}</small></label>`;
}
export function walletIdentity(state) {
  if (!state.chain?.team) return '';
  if (state.chain.plugin) {
    const identity = state.chain.guest ? '提交时请连接插件并授权 DID' :
      '插件 DID ' + esc(state.did.slice(0,10)) + '…' + esc(state.did.slice(-8));
    return '<small class="wallet-identity">团队测试链 · ' + identity + '</small>';
  }
  return '<small class="wallet-identity">团队测试链 · 本机授权账户 ' + nameOf(state,state.did) +
    ' · ' + esc(state.did.slice(0,10)) + '…' + esc(state.did.slice(-8)) + '</small>';
}
const options = values => Object.entries(values).map(([id, label]) => `<option value="${esc(id)}">${esc(label)}</option>`).join('');
const action = (key, id, label, style = 'link', demandId) =>
  `<button type="button" class="${style}" data-action="${key}" data-id="${esc(id)}"${demandId ? ` data-demand="${esc(demandId)}"` : ''}>${label}</button>`;
const dataTitle = listing => action('details', listing.id, esc(listing.title) + icon('arrow'), 'name');
const stars = score => Number.isInteger(score) && score >= 1 && score <= 5
  ? `<span class="stars">${'★'.repeat(score)}${'☆'.repeat(5 - score)}</span>` : '';
const when = time => new Date(time).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hour12: false });

function vectorOptions(current, installed = [], summary = false) {
  const values = summary ? { '': '基础摘录（无 AI）' } : { auto: '自动匹配', '': '关键词（无 AI）' };
  const option = (id, label) => `<option value="${id}"${id === current ? ' selected' : ''}>${label}</option>`;
  const manual = Object.keys(models).filter(id => installed.includes(id)).map(id => option(id, models[id].label)).join('');
  return Object.entries(values).map(([k,v]) => option(k,v)).join('') +
    (manual ? '<optgroup label="手动指定向量模型">' + manual + '</optgroup>' : '');
}

function llmOptions(current, testModels) {
  const choice = id => `<option value="${id}"${id === current ? ' selected' : ''}>${languageModels[id]}</option>`;
  if (!testModels) return choice('user-llm');
  return choice('user-llm') + '<optgroup label="本机测试">' +
    Object.keys(languageModels).filter(id => id !== 'user-llm').map(choice).join('') + '</optgroup>';
}

function modelSelect(current, state, search = false, custom = false) {
  if (current === null) return search ? '关键词搜索' : '基础摘录';
  const choices = [vectorOptions(current, state.vectorModels, !search)];
  if (search) choices.push(llmOptions(current, state.testModels));
  if (custom) choices.push(`<option value="custom" ${current === 'custom' ? 'selected' : ''}>宿主匹配</option>`);
  return `<select class="model" aria-label="${search ? '匹配模型' : '摘要模型'}">
    ${choices.join('')}</select>`;
}

export { icon, esc, nameOf, money, options, action, dataTitle, stars, when, modelSelect, vectorOptions, llmOptions };
