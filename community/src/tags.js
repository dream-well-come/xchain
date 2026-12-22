import { demandOpen } from './community.js';
import { normalizeTag, tagAliases, tagKey, uniqueTags } from './tag-names.js';
import { models, semanticMatch } from './match.js';

export function available(s, tab, owner = 'all') {
  const demand = tab === 'demands';
  const rows = demand ? s.demands.filter(d => demandOpen(s, d)) : s.listings.filter(l => l.active !== false);
  if (owner === 'all') return rows;
  const publisher = demand ? 'buyer' : 'seller';
  return rows.filter(row => owner === 'mine' ? row[publisher] === s.did : row[publisher] !== s.did);
}

// 每条有效记录对同一个标签只计一次，选择后用交集内的共现次数推荐下一项。
export function tagStats(rows, selected = []) {
  const keys = selected.map(tagKey);
  const counts = new Map(), items = [];
  for (const item of rows) {
    const names = uniqueTags(item.tags ?? []);
    const tags = names.map(tagKey);
    if (!keys.every(k => tags.includes(k))) continue;
    items.push(item);
    tags.forEach((key, i) => {
      if (keys.includes(key)) return;
      if (!counts.has(key)) counts.set(key, { key, name: names[i], count: 0 });
      counts.get(key).count++;
    });
  }
  return { items, choices: [...counts.values()].sort((a, b) => b.count - a.count) };
}

export function tagLibrary(state) {
  return tagStats([...available(state, 'plaza'), ...available(state, 'demands')]).choices;
}

export function directTags(choices, text) {
  const topic = normalizeTag(text).toLowerCase();
  return choices.filter(t => tagAliases(t.key).some(alias => topic.includes(alias)));
}

// 全库文字检索不设上限。只给本机模型提交至多 64 个候选，优先包含查询片段的标签。
export async function semanticTags(choices, text, model, embed) {
  if (!text.trim() || !Object.hasOwn(models, model)) return [];
  let shortlist = choices;
  if (choices.length > 64) {
    const query = normalizeTag(text).toLowerCase();
    const parts = new Set(query.match(/[\p{L}\d]/gu));
    const exact = directTags(choices, query);
    const overlap = choices.filter(t => t.key.includes(query) || [...t.key].some(c => parts.has(c)));
    const related = [...new Set([...exact, ...overlap])].slice(0, 40);
    shortlist = [...new Set([...related, ...choices.slice(0, 64)])].slice(0, 64);
  }
  const ranked = await semanticMatch(shortlist.map(t => ({ id: t.key, title: t.name })), '', embed,
    { ...models[model], asset: { title: text } });
  const index = new Map(shortlist.map(t => [t.key, t]));
  return ranked.slice(0, 5).map(r => index.get(r.id));
}

export function recentTags(did, additions) {
  const key = 'community.recentTags.' + did;
  try {
    const history = JSON.parse(localStorage.getItem(key) || '[]');
    const names = uniqueTags([...(additions ?? []), ...(Array.isArray(history) ? history : [])]).slice(0, 8);
    if (additions) localStorage.setItem(key, JSON.stringify(names));
    return names;
  } catch { return []; } // 禁用浏览器存储时仍可筛选。
}

export function paginate(list, page = 0, size = 24) {
  const pages = Math.ceil(list.length / size);
  const index = Math.max(0, Math.min(page, pages - 1));
  return { page: index, pages, rows: list.slice(index * size, (index + 1) * size) };
}
