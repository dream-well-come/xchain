import { fingerprintOf } from './fingerprint.js';
import { MAX_READ_BYTES } from './source.js';
import { MAX_SAMPLE_BYTES, sampleCount } from './sample.js';

function checkSize(size) {
  if (size > MAX_SAMPLE_BYTES) throw new Error('公开样本超过 2 MiB，请降低抽样比例');
}

// 只取本应用生成的 STORE ZIP 的文件内容，跳过路径、本地文件头和中央目录。
function contents(bytes) {
  const view = new DataView(bytes.buffer), end = bytes.length - 22;
  const u32 = i => view.getUint32(i, true), u16 = i => view.getUint16(i, true);
  const invalid = () => { throw new Error('数据集格式不符，请使用本应用生成的整包'); };
  if (end < 0 || u32(end) !== 0x06054b50 || u32(end + 16) + u32(end + 12) !== end) invalid();
  const limit = u32(end + 16);
  let i = 0, size = 0;
  for (let n = 0; n < u16(end + 10); n++) {
    if (i + 30 > limit || u32(i) !== 0x04034b50 || u16(i + 6) !== 0x800 ||
        u16(i + 8) || u16(i + 28) || u32(i + 18) !== u32(i + 22)) invalid();
    const start = i + 30 + u16(i + 26);
    i = start + u32(i + 18);
    if (i > limit) invalid();
    bytes.copyWithin(size, start, i);
    size += i - start;
  }
  if (i !== limit) invalid();
  return bytes.subarray(0, size);
}

// 保留原始字段、空格和引号内换行，避免将一条记录拆成多条。
function* table(text, sep) {
  const field = new RegExp('(?:"[^"]*(?:""[^"]*)*"|[^"\\r\\n' + sep + ']*)(' + sep + '|\\r\\n?|\\n|$)', 'y');
  let start = 0;
  while (field.lastIndex < text.length) {
    const match = field.exec(text);
    if (!match) throw new Error('表格引号格式不正确，请检查原件');
    if (match[1] === sep && field.lastIndex < text.length) continue;
    const row = text.slice(start, field.lastIndex - (match[1] === sep ? 0 : match[1].length));
    if (row.trim()) yield row;
    start = field.lastIndex;
  }
}

function* lines(text) {
  for (const [line] of text.matchAll(/[^\r\n]+/g)) {
    if (line.trim()) yield line;
  }
}

// 按最外层数组的逗号切分，再逐条验证。直接保留原文，避免长整数、浮点数被重新序列化。
function* elements(text) {
  text = text.trim();
  if (text[0] !== '[' || text.at(-1) !== ']') throw new Error('请检查原件是否为 JSON 数组');
  let start = 1, depth = 0, quoted = false;
  for (let i = 1; i < text.length - 1; i++) {
    const c = text[i];
    if (quoted && c === '\\') i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted) {
      if (c === '{' || c === '[') depth++;
      if (c === '}' || c === ']') depth--;
      if (!depth && c === ',') {
        yield text.slice(start, i).trim();
        start = i + 1;
      }
    }
  }
  yield text.slice(start, -1).trim();
}

function* jsonRecords(source) {
  for (const row of source) {
    try { JSON.parse(row); } catch { throw new Error('请检查 JSON 数据格式'); }
    yield row;
  }
}

// 同一比例始终选取每个等分区间的中点。
const midpoint = (i, total, count) => Math.floor((i + 0.5) * total / count);

// 两遍遍历避免把整份文本拆成数组常驻内存。
function select(rows, rate, unit, header = false) {
  let total = 0, first;
  for (const row of rows()) {
    if (!total) first = row;
    total++;
  }
  if (header) total--;
  if (unit === '行' && total === 1) return select(() => first, rate, '字符');
  const count = sampleCount(total, rate);
  checkSize(count);
  const result = header ? [first] : [];
  let index = header ? -1 : 0, picked = 0, size = 0;
  for (const row of rows()) {
    // 单行文本取中间连续的 Unicode 码点，保留可读性。
    const target = unit === '字符' ? Math.floor((total - count) / 2) + picked : midpoint(picked, total, count);
    if (index++ !== target) continue;
    size += row.length;
    checkSize(size);
    result.push(row);
    if (++picked === count) break;
  }
  const text = result.join(unit === '字符' ? '' : '\n');
  checkSize(new TextEncoder().encode(text).length);
  return { rate, unit, count, total, text };
}

export async function extractSample(file, fingerprint, rate) {
  if (!file?.size || file.size > MAX_READ_BYTES) throw new Error('请选择非空且不超过 32 MiB 的原件，或关闭抽样后发布');
  const kind = fingerprint.split(':')[0];
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (await fingerprintOf(new Blob([bytes]), kind) !== fingerprint) throw new Error('原件与挂单指纹不符');
  const ext = file.name?.split('.').at(-1).toLowerCase();
  if (kind === 'dataset-v1' || !['csv','tsv','json','jsonl','ndjson','txt','md','log'].includes(ext)) {
    const data = kind === 'dataset-v1' ? contents(bytes) : bytes;
    const total = data.length, count = sampleCount(total, rate);
    checkSize(count * 2);
    const hex = Array.from({ length: count }, (_, i) => data[midpoint(i, total, count)].toString(16).padStart(2, '0'));
    return { rate, unit: '字节', count, total, text: hex.join('') };
  }
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error('请使用 UTF-8 编码的文本原件'); }
  if (text.includes('\0')) throw new Error('原件含空字节，无法按文本抽样');
  if (ext === 'csv' || ext === 'tsv') return select(() => table(text, ext === 'csv' ? ',' : '\t'), rate, '条', true);
  if (ext === 'json') return select(() => jsonRecords(elements(text)), rate, '条');
  if (ext === 'jsonl' || ext === 'ndjson') return select(() => jsonRecords(lines(text)), rate, '条');
  return select(() => lines(text), rate, '行');
}
