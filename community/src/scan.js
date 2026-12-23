import { inspectQuality, parseJSON, tableRows, tableStats, textStats } from './quality.js';
import { redact, sensitiveField } from './summary.js';

// 小集合精确查重。不同记录过多时换用固定 256 KiB 的 HyperLogLog，仍逐条计入。
const seed = 2166136261;
function hash(text, value = seed) {
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
  return value;
}

function distinct(plain) {
  let exact = new Set(), size = 0, registers;
  function record(h) {
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    h ^= h >>> 16;
    const index = h & (registers.length - 1);
    registers[index] = Math.max(registers[index], 1 + Math.clz32(h | (registers.length - 1)));
  }
  function estimate() {
    if (registers) return;
    registers = new Uint8Array(1 << 18);
    for (const item of exact) record(hash(item));
    exact = null;
  }
  return {
    get estimated() { return !!registers; },
    add(item) {
      if (registers) return record(hash(item));
      if (exact.has(item)) return;
      // 文本行可能是一个大解码块的切片，避免一直引用整个块。
      exact.add(plain && item.length > 12 ? structuredClone(item) : item);
      size += item.length;
      if (exact.size > 131072 || size > 4 * 1024 ** 2) estimate();
    },
    addHash(h) { estimate(); record(h); },
    get size() {
      if (!registers) return exact.size;
      let sum = 0, empty = 0;
      const m = registers.length;
      for (const rank of registers) {
        sum += 2 ** -rank;
        if (!rank) empty++;
      }
      const n = 0.7213 / (1 + 1.079 / m) * m * m / sum;
      return Math.round(n <= 2.5 * m && empty ? m * Math.log(m / empty) : n);
    },
  };
}

const recordLimit = 8 * 1024 ** 2;
const invalid = format => { throw new Error(format + ' 格式异常，无法完成内容评估'); };
function bounded(text) {
  if (text.length > recordLimit) throw new Error('单条结构化记录超过 8,388,608 个字符，无法完整评估');
  return text;
}

// 只找顶层对象边界，字符串转义和嵌套跨块保留；语法仍交给 JSON.parse 校验。
function jsonRecords() {
  let phase = 'start', tail = '', depth = 0, quoted = false, escaped = false;
  return function* (text, end) {
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (!depth) {
        if (' \t\r\n'.includes(c)) continue;
        if (c === '[' && phase === 'start') phase = 'first';
        else if (c === '{' && (phase === 'start' || phase === 'first' || phase === 'next')) { start = i; depth++; }
        else if (c === ',' && phase === 'after') phase = 'next';
        else if (c === ']' && (phase === 'first' || phase === 'after')) phase = 'done';
        else invalid('JSON');
      } else if (quoted) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === '[' || c === '{') depth++;
      else if (c === ']' || c === '}') {
        if (--depth) continue;
        yield bounded(tail + text.slice(start, i + 1));
        tail = '';
        phase = phase === 'start' ? 'done' : 'after';
      }
    }
    if (depth) tail = bounded(tail + text.slice(start));
    if (end === true && (depth || !['start', 'done'].includes(phase))) invalid('JSON');
  };
}

// CSV 的双引号转义连续切换两次，不改变引号内外的状态。保留原始换行供下游处理。
function lines(csv, plain) {
  let tail = '', quoted = false, cr = '';
  return function* (text, end) {
    text = cr + text;
    cr = '';
    if (!end && text.endsWith('\r')) {
      cr = '\r';
      text = text.slice(0, -1);
    }
    let start = 0;
    const pattern = csv ? /"|\r\n?|\n/g : /\r\n?|\n/g;
    for (let m; (m = pattern.exec(text));) {
      if (m[0] === '"') quoted = !quoted;
      else if (!quoted) {
        yield tail + text.slice(start, pattern.lastIndex);
        tail = '';
        start = pattern.lastIndex;
      }
    }
    tail += text.slice(start);
    if (!plain) bounded(tail);
    if (end === true && quoted) invalid('表格');
    if (end === true && tail) yield tail;
    else if (plain && tail.length > recordLimit) {
      // 极长单行也只保留一段，避免中途将一行计为多行。
      const cut = tail.length - 2 - Number(/[\uDC00-\uDFFF]/.test(tail.at(-2)));
      yield tail.slice(0, cut);
      tail = tail.slice(cut);
    }
  };
}

export async function scanContent({ stream, extension, partial = false, signal, measure = true, safety = true, onText, onRow, onProgress }) {
  const format = extension.toUpperCase();
  const plain = ['TXT', 'MD', 'LOG'].includes(format);
  const csv = format === 'CSV' || format === 'TSV';
  if (!plain && !csv && !['JSON', 'JSONL', 'NDJSON'].includes(format)) {
    throw new Error('该格式暂不支持内容评估');
  }
  const records = format === 'JSON' ? jsonRecords() : lines(csv, plain);
  const seen = distinct(plain);
  let header = null, stats = csv || plain ? null : tableStats(format, null, measure, seen);
  let bytes = 0, risk = false, batch = '', previous = '', lineCount = 0, count = 0;
  let long = false, running = seed, trimmedHash, nonblank = false;
  async function flush(continued = false) {
    if (!batch) return;
    if (safety && !risk) {
      const raw = previous + batch;
      risk = redact(raw) !== raw;
      previous = continued ? raw.slice(-256) : '';
    }
    if (plain) await onText?.(batch, { continued });
    batch = '';
    signal?.throwIfAborted();
  }
  function rowOf(raw) {
    bounded(raw);
    try {
      if (csv) {
        const sep = format === 'CSV' ? ',' : '\t';
        if (raw.includes('"')) return tableRows(raw, sep, 65536).next().value;
        const row = raw.split(sep, 65537);
        if (row.length > 65536) throw new RangeError('单条记录超过 65,536 列，无法完整评估');
        for (let i = 0; i < row.length; i++) row[i] = row[i].trim();
        return row.length > 1 || row[0] ? row : undefined;
      }
      if (!raw.trim()) return;
      return parseJSON(raw);
    } catch (e) {
      if (e instanceof RangeError) throw e;
      invalid(format);
    }
  }
  async function consume(text, end) {
    if (/[\x00-\x08\x0b\x0e-\x1f]/.test(text)) throw new Error('包含非文本内容，无法按 UTF-8 文本评估');
    nonblank ||= /\S/.test(text);
    for (const raw of records(text, end)) {
      signal?.throwIfAborted();
      if (plain) {
        const continued = !end && !/[\r\n]$/.test(raw);
        if (continued || long) {
          await flush();
          batch = raw;
          await flush(continued);
          const part = trimmedHash == null ? raw.trimStart() : raw;
          const last = part.trimEnd();
          if (last) running = trimmedHash = hash(last, running);
          running = hash(part.slice(last.length), running);
          long = continued;
          if (continued) continue;
          if (trimmedHash != null && measure) seen.addHash(trimmedHash);
          if (trimmedHash != null) count++;
          running = seed;
          trimmedHash = undefined;
          lineCount++;
          continue;
        }
        lineCount++;
        const item = raw.trim();
        if (item) {
          if (measure) seen.add(item);
          count++;
        }
      } else {
        const row = rowOf(raw);
        if (row === undefined) continue;
        if (!stats) {
          header = row;
          stats = tableStats(format, header, measure, seen);
        } else {
          stats.add(row);
          const pending = onRow?.(row, header);
          if (pending?.then) await pending;
        }
      }
      if ((plain && onText) || (safety && !risk)) batch += raw;
      if (batch.length >= 32768) await flush();
    }
  }

  const decoder = new TextDecoder('utf-8', { fatal: true });
  function decode(chunk) {
    try { return decoder.decode(chunk, { stream: chunk != null }); }
    catch { throw new Error('无法识别为 UTF-8 文本，未完成评估'); }
  }
  const reader = stream.getReader();
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    signal?.throwIfAborted();
    for (;;) {
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      for (let i = 0; i < value.byteLength; i += 65536) {
        const chunk = value.subarray(i, i + 65536);
        await consume(decode(chunk), false);
        bytes += chunk.byteLength;
        onProgress?.(bytes);
        signal?.throwIfAborted();
      }
    }
    // 部分读取可能截止于 UTF-8 码点、引号或对象中间。丢弃未结束的末条。
    if (partial) await consume('', 'partial');
    else await consume(decode(), true);
    await flush();
    let quality;
    if (!nonblank || (!plain && !stats)) quality = inspectQuality('', extension);
    else if (!plain) quality = stats.finish();
    else quality = measure ? textStats(format, lineCount, count, seen) : { format, count, unit: '行', metrics: [] };
    if (safety) risk ||= quality.fields?.some(field => sensitiveField.test(field)) ?? false;
    return { quality, risk, bytes };
  } catch (e) {
    cancel();
    throw e;
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}
