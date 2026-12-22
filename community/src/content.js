import { AUTO_BYTES, openAssessment } from './source.js';
import { assessmentSample, memberLimit } from './assessment-sample.js';
import { datasetMembers } from './dataset-members.js';
import { scanContent } from './scan.js';
import { cleanText, columnProfile } from './profile.js';
import { keywords } from './match.js';
import { tagAliases } from './tag-names.js';

// 只保留匹配所需的词和摘要候选，后续分段与开头享有相同的入选机会。
function topics(state, { asset, checks, query }) {
  const wanted = new Set(), found = new Set(), cellHits = new Set(), best = new Map();
  const summary = checks.has('summary');
  function index(text) {
    for (const w of keywords(text.normalize('NFKC').toLowerCase())) wanted.add(w);
  }
  if (checks.has('match') && query) index(query);
  for (const rows of [checks.has('match') || checks.has('value') || checks.has('tags') ? state.demands : [],
    checks.has('value') || checks.has('tags') ? state.listings : []]) {
    for (const r of rows) {
      if (checks.has('match') || checks.has('value')) index([r.title, r.summary, ...r.tags ?? []].join(' '));
      if (checks.has('tags')) for (const t of r.tags ?? []) tagAliases(t).forEach(index);
    }
  }
  const title = keywords([asset.title, ...asset.tags ?? []].join(' ').toLowerCase()).slice(0, 32);
  let first = '', length = 0, order = 0, longest = '';
  function add(text) {
    if (!text) return;
    length += text.length + (length ? 1 : 0);
    first = length <= 12000 ? first + (first ? ' ' : '') + text : '';
    if (text.length > longest.length && longest.length < 160) longest = text.slice(0, 160).toWellFormed();
    if (wanted.size) for (const w of keywords(text.toLowerCase())) {
      if (wanted.delete(w)) found.add(w);
    }
    if (!summary) return;
    // 按与标题和标签的重合、信息长度选择候选，保留原顺序供最终摘要排序。
    for (const m of text.matchAll(/[^。！？!?\r\n]{1,120}[。！？!?]?/gu)) {
      const line = m[0].trim();
      if (!line || best.has(line)) continue;
      const score = title.reduce((n, t) => n + Number(line.toLowerCase().includes(t)), 0) + Math.min(40, line.length) / 40;
      if (best.size >= 32) {
        let low;
        for (const [key, item] of best) if (!low || item.score < low.score) low = { key, ...item };
        if (score <= low.score) continue;
        best.delete(low.key);
      }
      best.set(line, { score, order: order++ });
    }
  }
  // 单元格仅参与本机比对，只保留需要检索的词，避免把原始行写入摘要或外发。
  // 检索词只会减少，同一次评估中已核对的短字段无需重复脱敏和分词。
  const checked = new Set();
  function matchText(value) {
    if (!wanted.size || checked.has(value)) return;
    if (value.length <= 12 && checked.size < 4096) checked.add(value);
    const text = cleanText(value, Number.MAX_SAFE_INTEGER).toLowerCase();
    for (const w of keywords(text)) if (wanted.delete(w)) cellHits.add(w);
  }
  function finish() {
    if (length <= 12000) return { content:[first, ...cellHits].join(' ').trim(), summary:first };
    const lines = [...best].sort((a,b) => a[1].order - b[1].order).map(([s]) => s).join('\n');
    return { content:[...found, ...cellHits].join(' ') || lines || longest, summary:lines };
  }
  return { add, finish, matchText:wanted.size ? matchText : undefined };
}

// 长文各段均参与向量计算，按段长汇总为单位向量。短材料仍走原有检索路径。
function vectors(encode) {
  let sum, pending = '', failed = false;
  async function add(text) {
    if (failed || !text) return;
    pending += (pending ? ' ' : '') + text;
    if (!sum && pending.length <= 200) return;
    try {
      const parts = pending.match(/.{1,180}/gsu) ?? [];
      pending = '';
      for (let i = 0; i < parts.length; i += 16) {
        const batch = parts.slice(i, i + 16);
        const rows = await encode(batch);
        if (!rows?.[0]?.length || rows.length !== batch.length) throw new Error();
        sum ??= new Float64Array(rows[0].length);
        rows.forEach((row, j) => {
          if (row.length !== sum.length || Math.abs(Math.hypot(...row) - 1) > .01) throw new Error();
          row.forEach((v, k) => { sum[k] += v * batch[j].length; });
        });
      }
    } catch { failed = true; }
  }
  function finish() {
    if (!sum && !failed) return;
    const norm = sum && Math.hypot(...sum);
    return !failed && norm ? sum.map(x => x / norm) : null;
  }
  return { add, finish };
}

const formats = new Set(['txt','log','md','csv','tsv','json','jsonl','ndjson']);

// 地址和本机文件始终由当前页面持有。只把评估材料交给模型，绝不把链接本身当文件内容。
async function* inputs(source, full, signal) {
  const { remote, file, extension, fingerprint, text } = source;
  if (remote) {
    yield await openAssessment(remote.kind, remote.url, { full, auto:true, signal });
    return;
  }
  const budget = full ? Infinity : AUTO_BYTES;
  if (!fingerprint?.startsWith('dataset-v1:')) {
    yield await assessmentSample(file ?? new Blob([text]), extension, file && formats.has(extension) ? budget : Infinity, signal);
    return;
  }
  const ext = member => member.name.split('.').at(-1).toLowerCase();
  const entries = datasetMembers(file, signal);
  // 仅在可能超预算时保留成员引用，不把整包内容读入内存。
  const members = file.size > budget ? await Array.fromAsync(entries) : entries;
  const limit = Array.isArray(members)
    ? memberLimit(members.filter(m => formats.has(ext(m))).map(m => m.size), budget) : Infinity;
  for await (const member of members) {
    const extension = ext(member);
    yield await assessmentSample(member, extension, formats.has(extension) ? limit : Infinity, signal);
  }
}

// 跨批次的 PEM 内容不能在下一批恢复为明文。极长的未断行凭据同样不送模型。
function scrubber() {
  let privateKey = false;
  return text => {
    if (privateKey) {
      const end = /-----END [ A-Z]*PRIVATE KEY-----/i.exec(text);
      if (!end) return '';
      text = text.slice(end.index + end[0].length);
    }
    for (const key of text.matchAll(/-----(BEGIN|END) [ A-Z]*PRIVATE KEY-----/gi)) privateKey = key[1].toUpperCase() === 'BEGIN';
    return cleanText(text, Number.MAX_SAFE_INTEGER);
  };
}

export async function examine(state, input, vector, language, generate) {
  const { source, signal, checks, progress } = input;
  const topic = topics(state, input);
  const embed = vector ? vectors(vector) : null;
  const ai = language && await import('./llm.js');
  const reader = ai && ai.modelReader(input, generate);
  const bundle = source.fingerprint?.startsWith('dataset-v1:');
  let bytes = 0, count = 0, missed = 0, sampled = 0, windows = 0, total = 0, risk = false, profile, quality;
  const members = [];
  const wantsText = reader || embed || ['summary','match','value','tags'].some(k => checks.has(k));
  async function add(text) {
    topic.add(text);
    if (embed) await embed.add(text);
    signal?.throwIfAborted();
  }
  const full = !!(vector || language || input.scope === 'full');
  for await (const item of inputs(source, full, signal)) {
    signal?.throwIfAborted();
    const { extension, stream, partial } = item;
    total = bundle ? total + item.total : item.total;
    if (!formats.has(extension) || item.total === 0) {
      await stream.cancel();
      missed++;
      continue;
    }
    const cells = reader && input.includeCells;
    const table = wantsText ? columnProfile(extension.toUpperCase(), cells, topic.matchText) : null;
    const scrub = scrubber();
    let split = false, last = -1;
    const scan = await scanContent({ stream, extension, partial:partial && !item.windows, signal,
      measure: checks.has('quality'), safety: checks.has('safety'),
      onRow: cells ? (row, header) => reader.write(table.add(row, header)) : table?.add,
      onProgress(size) {
        const mb = Math.floor((bytes + size) / 1048576);
        if (mb !== last) {
          progress?.('正在扫描' + (partial ? '评估样本' : '完整内容') + ' · 已分析 ' + (bytes + size).toLocaleString() + ' 字节');
          last = mb;
        }
      },
      onText: wantsText ? async (text, { continued }) => {
        const unsafe = continued || split;
        split = continued;
        if (unsafe && (reader || embed)) throw new Error('超长单行无法安全脱敏，未完成 AI 评估。请分行或使用基础规则。');
        const safe = scrub(text);
        await add(safe);
        if (reader) await reader.write(safe);
      } : undefined,
    });
    bytes += scan.bytes;
    risk ||= scan.risk;
    const { fields, ...q } = scan.quality;
    if (partial) {
      sampled++;
      if (item.windows) windows++;
      q.sampled = true;
      if (!q.count) q.note = '样本内没有完整记录，请改用全量评估。';
    }
    quality = q;
    count++;
    if (bundle) members.push(q);
    profile = table?.finish();
    if (profile) await add(profile.fields.join('、'));
    if (reader) {
      const metrics = q.metrics.map(m => m.label + m.value).join('、');
      const facts = profile ? ai.describeTable(profile) : q.count + q.unit;
      await reader.write([bundle && '成员 ' + count, facts, metrics].filter(Boolean).join('。'));
    }
  }
  signal?.throwIfAborted();
  if (!count) throw new Error('没有可分析的文件。支持 UTF-8 文本、CSV、TSV、JSON、JSONL 和 NDJSON。');
  if (bundle) {
    quality = { format:'数据集', unit:'份', count, metrics:[], members };
    profile = null;
  }
  const result = topic.finish();
  if (profile && result.summary) {
    result.summary = result.summary.length <= 11994 ? '包含字段 ' + result.summary + '。' : '共 ' + profile.fields.length + ' 个可用字段。';
  }
  const material = reader && !missed ? { profile, ...await reader.finish() } : undefined;
  return { ...result, material, vector:embed?.finish(), risk, quality,
    coverage: { bytes, partial:!!(sampled || missed), total, sampled, windows,
      remote:!!source.remote || !!source.fromURL, missed, count } };
}
