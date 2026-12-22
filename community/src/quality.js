function rate(label, n, total, detail) {
  const percent = n * 100 / total;
  const value = percent > 0 && percent < 0.1 ? '<0.1%' :
    percent > 99.9 && percent < 100 ? '>99.9%' : percent.toFixed(1) + '%';
  return { label, value, detail: detail + '（' + n + '/' + total + '）' };
}

// 从上一个分隔符处继续匹配，允许引号内换行、分隔符及双引号转义。
export function* tableRows(text, separator, maxWidth = Infinity) {
  const field = new RegExp('(?:"((?:[^"]|"")*)"|([^"\\r\\n' + separator + ']*))(' + separator + '|\\r\\n?|\\n|$)', 'y');
  let row = [];
  while (field.lastIndex < text.length) {
    const part = field.exec(text);
    if (!part) throw new Error('引号格式不正确');
    row.push((part[1] == null ? part[2] : part[1].replaceAll('""', '"')).trim());
    if (part[3] === separator) {
      if (row.length >= maxWidth) throw new RangeError('单条记录超过 65,536 列，无法完整评估');
      if (field.lastIndex < text.length) continue;
      row.push('');
    }
    if (row.length > 1 || row[0]) yield row;
    row = [];
  }
}

// 避免相邻的长整数 ID 经浮点舍入后被误计为同一条。
export const parseJSON = s => JSON.parse(s, (_, v, context) =>
  typeof v === 'number' && !Number.isSafeInteger(v) && JSON.rawJSON ? JSON.rawJSON(context.source) : v);

export function* jsonRows(text, lines) {
  if (lines) {
    for (const line of text.split(/\r\n?|\n/)) if (line.trim()) yield parseJSON(line);
  } else {
    const rows = parseJSON(text);
    if (!Array.isArray(rows)) throw new Error('需要对象数组');
    yield* rows;
  }
}

function duplicates(count, seen) {
  const duplicate = Math.max(0, count - seen.size);
  const metric = rate('重复率', duplicate, count, '相同记录从第二次起计为重复');
  if (seen.estimated) {
    metric.value = '约 ' + metric.value;
    metric.detail = '按参与评估的不同记录数估算';
  }
  return metric;
}

// 同步小文件检查和分块扫描共用相同的空值、字段并集和重复率口径。
export function tableStats(format, header, measure, seen = new Set()) {
  const json = header === null;
  const keys = new Set(header), widths = new Map();
  let count = 0, filled = 0, keyLength = 0;
  function add(row) {
    if (json && (!row || typeof row !== 'object' || Array.isArray(row) || JSON.isRawJSON?.(row))) {
      throw new Error('需要对象记录');
    }
    // 未选质量评估时只读取字段结构，不统计填充率或查重。
    const names = json ? Object.keys(row) : null;
    if (json) for (const name of names) if (!keys.has(name)) {
      keys.add(name);
      keyLength += name.length;
      if (keys.size > 65536 || keyLength > 4 * 1024 ** 2) throw new Error('JSON 字段过多或过长，无法完整评估');
    }
    count++;
    if (!measure) return;
    names?.sort();
    const width = json ? names.length : row.length;
    widths.set(width, (widths.get(width) ?? 0) + 1);
    const values = json ? names.map(k => row[k]) : row.length <= header.length ? row : row.slice(0, header.length);
    for (const v of values) if (v != null && (typeof v !== 'string' || v.trim())) filled++;
    seen.add(JSON.stringify(json ? [names, values] : row));
  }
  function finish() {
    const fields = json ? [...keys] : header;
    const report = { format, count, unit: '条', metrics: [], fields };
    if (!measure) return report;
    if (!count || !fields.length) return { ...report, note: '缺少字段或数据记录，无法评估。' };
    report.metrics.push(
      rate('字段填充率', filled, count * fields.length, '已填字段占比，缺失、空白和 null 计为空'),
      rate('结构一致率', widths.get(fields.length) ?? 0, count,
        json ? '顶层字段与全部记录的字段并集一致' : '列数与表头一致'),
      duplicates(count, seen),
    );
    if (keys.has('') || keys.size !== fields.length) report.note = '字段名为空或重复，请核对。';
    return report;
  }
  return { add, finish };
}

export function textStats(format, lines, count, seen) {
  if (!count) return { format, count, unit: '条', metrics: [], note: '内容为空，无法评估。' };
  return { format, count, unit: '行', metrics: [
    rate('空行率', lines - count, lines, '空白行占总行数，末尾换行不另计'),
    duplicates(count, seen),
  ], note: '按去除首尾空白的非空行查重。' };
}

export function inspectQuality(text, extension, measure = true) {
  const format = extension.toUpperCase();
  const empty = { format, count: 0, unit: '条', metrics: [] };
  if (!text.trim()) return { ...empty, note: '内容为空，无法评估。' };
  text = text.replace(/^\uFEFF/, '');
  const json = ['JSON', 'JSONL', 'NDJSON'].includes(format);
  if (json || format === 'CSV' || format === 'TSV') {
    try {
      const rows = json ? jsonRows(text, format !== 'JSON') : tableRows(text, format === 'CSV' ? ',' : '\t');
      const stats = tableStats(format, json ? null : rows.next().value ?? [], measure);
      for (const row of rows) stats.add(row);
      return stats.finish();
    } catch {
      const expected = json ? (format === 'JSON' ? '对象数组' : '每行一个对象') : '分隔符及引号';
      return { ...empty, note: format + ' 格式异常，请检查' + expected + '。' };
    }
  }
  if (!measure) return empty;
  if (!['TXT', 'MD', 'LOG'].includes(format)) return { ...empty, note: '该格式暂不支持内容质量评估。' };
  const lines = text.split(/\r\n?|\n/);
  if (lines.at(-1) === '') lines.pop();
  const records = lines.map(line => line.trim()).filter(Boolean);
  return textStats(format, lines.length, records.length, new Set(records));
}
