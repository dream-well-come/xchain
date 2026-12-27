const sentences = typeof globalThis.Intl?.Segmenter === 'function'
  ? new Intl.Segmenter('zh-CN', { granularity: 'sentence' }) : null;
const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);
export const sensitiveField = /密码|私钥|助记词|密钥|邮箱|电话|手机|身份证|password|token|secret|private[_ -]?key|api[_ -]?key|e.?mail|phone/i;

// 在分句和推理之前屏蔽常见敏感内容。发布前仍需用户核对。
export function redact(text) {
  return text
    .replace(/-----BEGIN [ A-Z]*PRIVATE KEY-----[\s\S]*?(?:-----END [ A-Z]*PRIVATE KEY-----|$)/gi, '***')
    .replace(/(?:私钥|密码|助记词|密钥|private[_ -]?key|api[_ -]?key|password|secret|token|bearer)["'\s:=：为是]+[^\r\n。！？]*/gi, '***')
    .replace(/\b(?:sk-[\w-]{10,}|(?:0x)?[a-f\d]{64})\b/gi, '***')
    .replace(/(?<![\w.+%-])[\w.+%-]+@[\w.-]+\.[a-z]{2,}/gi, '***')
    .replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, '***')
    .replace(/(?<!\d)(?:\+?86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?!\d)/g, '***');
}

function candidates(text) {
  const unique = new Set();
  const safe = redact(text);
  const segments = sentences ? Array.from(sentences.segment(safe), s => s.segment)
    : safe.split(/(?<=[。！？!?])|(?<=\.)\s+|[\r\n]+/u);
  for (const segment of segments) {
    if (segment.includes('***')) continue;
    // 长句优先在逗号、分号或空格处分段，避免截断 Unicode 代理对。
    const parts = segment.trim().match(/.{1,120}$|.{40,119}[，,；; ]|.{1,120}/gu) ?? [];
    for (const part of parts) if (/[\p{L}\p{N}]/u.test(part)) unique.add(part.trim());
  }
  return [...unique];
}

export async function summarize(source, embed, documentVector) {
  const { text, title = '', tags = [] } = source ?? {};
  if (typeof text !== 'string' || text.length > 12000) throw new Error('请提供不超过 12000 字的数据说明');
  if (typeof title !== 'string' || !Array.isArray(tags) || tags.some(t => typeof t !== 'string')) {
    throw new Error('请检查资产标题和标签');
  }
  const lines = candidates(text);
  if (!lines.length) throw new Error('没有可提取的文字，请补充数据说明');
  if (embed == null) {
    const first = lines.slice(0, 3);
    while ([...first.join(' ')].length > 180) first.pop();
    return first.join(' ');
  }
  const topic = redact([title, ...tags].join(' ')).replaceAll('***', ' ').trim();
  const inputs = topic ? [...lines, topic] : lines;
  const vectors = [];
  for (let i = 0; i < inputs.length; i += 32) {
    const batch = inputs.slice(i, i + 32);
    const rows = await embed(batch);
    if (!Array.isArray(rows) || rows.length !== batch.length) throw new Error('摘要模型返回的向量无效');
    vectors.push(...rows);
  }
  const size = vectors?.[0]?.length;
  if (!size || !vectors.every(v =>
    (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === size && Math.abs(dot(v, v) - 1) < 0.01)) {
    throw new Error('摘要模型返回的向量无效');
  }

  // 输入均为单位向量。向量和归一化后即为正文语义中心。
  const center = documentVector ?? new Float64Array(size);
  if (center.length !== size) throw new Error('摘要向量维度不一致');
  if (!documentVector) lines.forEach((_, i) => vectors[i].forEach((x, j) => { center[j] += x; }));
  const norm = Math.sqrt(dot(center, center)) || 1;
  const relevance = lines.map((_, i) => {
    const centrality = dot(vectors[i], center) / norm;
    const related = topic ? 0.65 * centrality + 0.35 * dot(vectors[i], vectors.at(-1)) : centrality;
    // 轻度降低短标题与碎片的权重，16 个字符后不再奖励长度。
    return [...lines[i]].length < 16 ? related * 0.9 : related;
  });

  // 最大边际相关性（MMR）兼顾主题与信息差异。最终按原顺序摘录。
  const selected = [];
  let remaining = 180;
  while (selected.length < 3) {
    let best = -1, max = -Infinity;
    for (const [i, line] of lines.entries()) {
      if ([...line].length > remaining) continue;
      const overlap = Math.max(0, ...selected.map(j => dot(vectors[i], vectors[j])));
      const score = 0.75 * relevance[i] - 0.25 * overlap;
      if (overlap < 0.95 && score > max) { best = i; max = score; }
    }
    if (best < 0) break;
    selected.push(best);
    remaining -= [...lines[best]].length + 1;
  }
  return selected.sort((a, b) => a - b).map(i => lines[i]).join(' ');
}
