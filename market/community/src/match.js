import { parseCoins } from './coins.js';

// 这里只声明可选模型的展示名称和筛选参数，不加载推理库。
export const models = {
  'bge-small-zh-v1.5': { label: 'BGE Small 中文 v1.5', threshold: 0.535, gap: 0.10 },
  'multilingual-e5-small': { label: 'E5 Small 多语言', threshold: 0.88, gap: 0.015, nonHan: 0.795 },
};

export const languageModels = {
  'user-llm': '自定义大模型',
  'qwen-local': 'Qwen2.5 1.5B · llama.cpp',
  'qwen2.5:7b': 'Qwen2.5 7B · Ollama',
  'gemma3:4b': 'Gemma 3 4B · Ollama',
};

const normalize = text => text.normalize('NFKC').toLowerCase().trim();

// 中文用相邻双字匹配，允许“华东区便利店”找到“华东便利店”。
export function keywords(text) {
  const words = new Set();
  const cleaned = text.replace(/我的|有哪些|哪些|能匹配|匹配|的需求|需求|数据/g, ' ');
  for (const part of cleaned.match(/\p{Script=Han}+|[a-z0-9]+/gu) ?? []) {
    if (part.length <= 2 || /^[a-z0-9]/.test(part)) words.add(part);
    else for (let i = 1; i < part.length; i++) words.add(part.slice(i - 1, i + 1));
  }
  return [...words];
}

// 匹配完整数值后再校验。超精度、错误分组或科学计数法都不能截成另一笔金额。
const budget = /(?:((?:最低|最高)?(?:预算|价格|价位)|最低价|最高价) *:? *)?(?:(不低于|不超过|不高于|至少|最多|>=|<=|≥|≤) *)?([+-]?(?:\d+(?:[.,]\d+)*|\.\d+)(?:e[+-]?\d+)?)(?: *(测试币|聪))?(?: *(以上|以下|以内))?/g;

function searchAmount(number, unit) {
  if (number.includes(',') && !/^[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?$/.test(number)) return null;
  const digits = number.replaceAll(',', '');
  // 旧查询只有显式指定最小单位时才沿用整数语义。
  if (unit === '聪') return /^\d+$/.test(digits) ? BigInt(digits) : null;
  try { return BigInt(parseCoins(digits)); }
  catch { return null; }
}

export function candidates(items, query, asset) {
  // 资产说明中的价格是资料内容，不是预算指令。
  if (asset) return { items, text: normalize([asset.title, ...(asset.tags ?? []), asset.summary].join(' ')) };
  const input = normalize(query).replace(/\s+/g, ' ');
  const limits = [];
  const text = input.replace(budget, (raw, label, op, digits, unit, suffix, offset) => {
    // 日期、评分、样本数量以及未指明金额的数字均保留为关键词。
    if (!label && !unit && !(raw === input && (op || suffix))) return raw;
    if (!unit && /^(?:\s*(?:年|月|日|季度|天|条|行|份|个|万|亿|元|%|分|岁|小时|[-/:]\d))/.test(input.slice(offset + raw.length))) return raw;
    if (!label && !op && /[\w./]/.test(input[offset - 1] ?? '')) return raw;
    const amount = searchAmount(digits, unit);
    const minimum = /最低|不低于|至少|>=|≥|以上/.test(raw);
    limits.push(value => amount !== null && (minimum ? value >= amount : value <= amount));
    return ' ';
  }).replace(/^[\s,。;、]+|[\s,。;、]+$/g, '');
  if (!limits.length) return { items, text: input };
  const filtered = items.filter(item => {
    const value = item.price ?? item.budget;
    return /^[1-9]\d*$/.test(value) && limits.every(test => test(BigInt(value)));
  });
  return { items: filtered, text: keywords(text).length ? text : '' };
}

export function match(items, query = '', asset) {
  const { items: filtered, text } = candidates(items, query, asset);
  if (!text) return filtered.slice();
  return keywordScores(filtered, text).map(r => r.item);
}

// 明确的短语或标签直接查找。短词未命中时仍可借助语义检索找到近义词。
export function autoModel(text = '', items = []) {
  const topic = candidates([], text).text;
  if (topic.length < 2 || !/\p{L}/u.test(topic)) return '';
  const exact = value => {
    const word = normalize(value);
    return word === topic || (topic.length <= 8 && word.includes(topic));
  };
  if (items.some(i => exact(i.title ?? i.name ?? '') || i.tags?.some(exact))) return '';
  return /\p{L}/u.test(topic.replace(/\p{Script=Han}/gu, '')) ? 'multilingual-e5-small' : 'bge-small-zh-v1.5';
}

export async function autoMatch(items, query = '', asset, encode, installed = Object.keys(models)) {
  const { items: allowed, text } = candidates(items, query, asset);
  const hits = text ? keywordScores(allowed, text) : [];
  const model = allowed.length ? autoModel(text, allowed) : '';
  if (!model || !installed.includes(model)) {
    const rows = text ? hits.map(h => h.item) : allowed;
    return { model: '', ranked: rows.map(({ id }) => ({ id, score: null })) };
  }
  const semantic = await semanticMatch(allowed, query, texts => encode(model, texts, 'search'), { ...models[model], asset });
  // 优先保留全部关键词命中的结果。语义相似度只在模型实际命中时显示。
  const scores = new Map(semantic.map(r => [r.id, r.score]));
  const complete = hits.filter(h => h.hits.length === h.total).map(h => h.item.id);
  const ids = new Set([...complete, ...scores.keys(), ...hits.map(h => h.item.id)]);
  return { model, ranked: [...ids].map(id => ({ id, score: scores.get(id) ?? null })) };
}

export function keywordScores(items, text, includeEmpty = false) {
  const terms = keywords(normalize(text));
  if (!terms.length && text.trim()) terms.push(normalize(text));
  const results = [];
  for (const item of items) {
    const title = normalize(item.title);
    const tags = normalize((item.tags ?? []).join(' '));
    const summary = normalize(item.summary ?? '');
    const hits = [];
    let score = 0;
    for (const word of terms) {
      if (title.includes(word)) score += 3;
      else if (tags.includes(word)) score += 2;
      else if (summary.includes(word)) score++;
      else continue;
      hits.push(word);
    }
    if (score || includeEmpty) results.push({ item, score, hits, total: terms.length });
  }
  return results.sort((a, b) => b.score - a.score);
}

// 先应用金额硬约束。模型仅接收检索文本和公开内容，不接收身份或交易字段。
export async function semanticMatch(items, query, embed, { threshold = 0.5, gap = 1, nonHan, asset } = {}) {
  const { items: filtered, text } = candidates(items, query, asset);
  if (!text || !filtered.length) return filtered.map(({ id }) => ({ id, score: null }));
  if (nonHan && !/\p{Script=Han}/u.test(text)) threshold = nonHan;
  const ranked = (await semanticScores(filtered, text, embed)).filter(r => r.score > 0 && r.score >= threshold);
  return ranked.filter(r => r.score >= ranked[0].score - gap);
}

export async function semanticScores(filtered, text, embed) {
  const documents = filtered.map(({ title, tags, summary }) =>
    [title, tags?.join(' '), summary].filter(Boolean).join('。'));
  const vectors = await embed([text, ...documents]);
  const size = vectors?.[0]?.length;
  if (!size || vectors.length !== documents.length + 1 || !Array.isArray(vectors) ||
      vectors.some(v => v?.length !== size || !v.every?.(Number.isFinite) ||
        Math.abs(v.reduce((sum, x) => sum + x * x, 0) - 1) > 0.01)) {
    throw new Error('模型须为每段文本返回同维度的单位向量');
  }
  // 单位向量点积等于余弦相似度，浮点舍入可能使结果略大于 1。
  return filtered.map(({ id }, i) => ({
    id, score: Math.max(-1, Math.min(1, vectors[i + 1].reduce((sum, x, j) => sum + x * vectors[0][j], 0))),
  })).sort((a, b) => b.score - a.score);
}
