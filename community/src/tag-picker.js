import { esc, icon } from './ui.js';
import { normalizeTag, tagKey, tagAliases } from './tag-names.js';
import { paginate, recentTags, semanticTags, tagStats } from './tags.js';
import { pinyinKey } from './pinyin.js';
import { models } from './match.js';

const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ#';
const byName = new Intl.Collator('zh-CN-u-co-pinyin', { numeric: true });

export function tagIndex(choices) {
  return choices.map(tag => {
    const aliases = tagAliases(tag.key), sounds = aliases.map(pinyinKey);
    return { ...tag, letter: sounds[0].letter, aliases,
      spellings: sounds.flatMap(s => [s.full, s.initials]) };
  }).sort((a, b) => letters.indexOf(a.letter) - letters.indexOf(b.letter) || byName.compare(a.name, b.name));
}

export function findTags(index, query, letter = '') {
  const text = normalizeTag(query).toLowerCase();
  const spelling = /^[a-zü0-9 -]+$/.test(text) && text.replace(/[ -]/g, '').replaceAll('ü', 'v');
  return index.filter(t => (!letter || t.letter === letter) && (!text ||
    t.aliases.some(a => a.includes(text)) || (spelling && t.spellings.some(s => s.includes(spelling)))));
}

const buttons = tags => tags.map(({ name, count }) =>
  `<button type="button" data-pick="${esc(name)}">${esc(name)}<small>${count}</small></button>`).join('');

export function openTags(modal, rows, { selected, model }, did, encode, apply) {
  const draft = [...selected];
  const recent = recentTags(did).map(tagKey);
  const ai = Object.hasOwn(models, model);
  modal.innerHTML = `<div class="tag-picker">
    <div class="row"><h2 id="dialog-title">更多标签</h2>
      <button type="button" class="close" aria-label="关闭" data-action="close">${icon('close')}</button></div>
    <div class="row tag-search"><input type="search" maxlength="80" aria-label="搜索标签" autofocus placeholder="搜索中文、拼音、首字母或英文">
      ${ai ? '<button class="soft" data-meaning>语义搜索</button>' : ''}</div>
    <div class="picked"></div>
    <div class="tag-scroll">
      <div class="related" role="status"></div>
      <div class="highlights"></div>
      <div class="row"><b class="tag-total"></b><small>数字为匹配条数</small></div>
      <div class="alphabet" aria-label="按首字母筛选"></div>
      <div class="tag-list"></div>
    </div>
    <footer><span>同时包含所选标签</span><button data-action="close" class="outline">取消</button>
      <button class="primary" data-confirm></button></footer>
  </div>`;
  const box = modal.firstElementChild;
  const get = selector => box.querySelector(selector);
  const input = get('input'), meaning = get('[data-meaning]');
  let choices, index, page = 0, letter = '', version = 0;

  function show() {
    version++;
    get('.related').replaceChildren();
    if (ai) {
      meaning.disabled = !choices.length || (!input.value.trim() && !draft.length);
      meaning.textContent = input.value.trim() ? '语义搜索' : '语义关联';
    }
    get('.highlights').hidden = Boolean(input.value || letter);
    const matched = findTags(index, input.value, letter);
    const batch = paginate(matched, page, 36);
    get('.tag-total').textContent = (input.value || letter ? '匹配标签' : draft.length ? '可叠加标签' : '全部标签') + ' · ' + matched.length;
    for (const b of get('.alphabet').children) b.setAttribute('aria-pressed', b.dataset.letter === letter);
    get('.tag-list').innerHTML = buttons(batch.rows) || (draft.length && !choices.length
      ? '<p>当前结果没有其他标签可选。</p>' : '<p>没有匹配的标签，试试其他关键词或移除已选标签。</p>');
    if (batch.pages > 1) get('.tag-list').insertAdjacentHTML('beforeend', `<div class="pager">
      <button data-step="-1" ${page ? '' : 'disabled'}>上一页</button><small>${page + 1} / ${batch.pages}</small>
      <button data-step="1" ${page + 1 < batch.pages ? '' : 'disabled'}>下一页</button></div>`);
    get('.tag-scroll').scrollTop = 0;
  }

  function update() {
    const stats = tagStats(rows, draft);
    choices = stats.choices;
    index = tagIndex(choices);
    const initials = new Set(index.map(t => t.letter));
    get('.alphabet').innerHTML = ['', ...letters].map(c =>
      `<button data-letter="${c}" ${c && !initials.has(c) ? 'disabled' : ''}>${c || '全部'}</button>`).join('');
    get('.picked').innerHTML = draft.length ? draft.map(t =>
      `<button class="selected-tag" data-pick="${esc(t)}">${esc(t)}${icon('close')}</button>`).join('') +
      '<button class="link" data-reset>清空标签</button>' : '';
    const last = recent.map(k => choices.find(t => t.key === k)).filter(Boolean);
    get('.highlights').innerHTML = (last.length ? '<b>最近使用</b><div>' + buttons(last) + '</div>' : '') +
      (choices.length ? '<b>' + (draft.length ? '推荐筛选' : '热门标签') + '</b><div>' + buttons(choices.slice(0, 8)) + '</div>' : '');
    get('[data-confirm]').textContent = '查看 ' + stats.items.length + ' 条结果';
    letter = input.value = '';
    page = 0;
    show();
  }

  async function related() {
    const current = ++version;
    const output = get('.related');
    output.textContent = '正在本机查找关联标签…';
    try {
      const tags = await semanticTags(choices, input.value.trim() || draft.join(' '), model, texts => encode(model, texts, 'search'));
      if (current === version) output.innerHTML = tags.length
        ? '<b>语义关联</b><div>' + buttons(tags) + '</div>' : '暂无语义关联标签';
    } catch {
      if (current === version) output.textContent = '模型不可用，仍可按文字和拼音检索。';
    }
  }

  input.oninput = () => { page = 0; letter = ''; show(); };
  box.onclick = e => {
    const button = e.target.closest('button');
    if (!button) return;
    const { pick, reset, step, letter: initial, confirm } = button.dataset;
    if (button === meaning) return related();
    if (confirm != null) {
      modal.close();
      return apply(draft);
    }
    if (step) { page += Number(step); return show(); }
    if (initial != null) { letter = initial; page = 0; return show(); }
    if (reset != null) draft.length = 0;
    else if (pick) {
      const i = draft.indexOf(pick);
      if (i < 0) draft.push(pick);
      else draft.splice(i, 1);
    } else return;
    update();
  };
  update();
  modal.showModal();
}
