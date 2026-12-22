// 仅合并含义明确的别名。展示和发布保留首次输入的名称。
const aliases = new Map();
for (const group of [['餐饮', '餐饮行业', '餐饮业'], ['电商', '电子商务'], ['零售', '零售行业', '零售业']]) {
  for (const name of group) aliases.set(name, group);
}

export function normalizeTag(text) {
  return typeof text === 'string' ? text.normalize('NFKC').trim().replace(/\s+/gu, ' ') : '';
}

function keyOf(name) {
  const key = name.toLowerCase();
  return aliases.get(key)?.[0] ?? key;
}

export function tagKey(text) {
  return keyOf(normalizeTag(text));
}

export function tagAliases(text) {
  const key = tagKey(text);
  return key ? [...(aliases.get(key) ?? [key])] : [];
}

export function uniqueTags(tags) {
  const names = new Map();
  for (const tag of tags) {
    const name = normalizeTag(tag);
    const key = keyOf(name);
    if (key && !names.has(key)) names.set(key, name);
  }
  return [...names.values()];
}

export function splitTags(text) {
  return uniqueTags(normalizeTag(text).split(/[,、]/));
}
