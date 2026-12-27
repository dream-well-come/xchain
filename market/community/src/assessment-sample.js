// 内部评估样本不参与发布、指纹和交付。整包先满足小文件，剩余字节由大文件均分。
export function memberLimit(sizes, budget) {
  const sorted = sizes.slice().sort((a, b) => a - b);
  for (let i = 0; i < sorted.length; i++) {
    const limit = Math.floor(budget / (sorted.length - i));
    if (sorted[i] > limit) return limit;
    budget -= sorted[i];
  }
  return Infinity;
}

// 任意偏移可能落在带引号的跨行单元格内。只对可按换行分隔的文件跨区取样。
async function lineBased(file, extension, signal) {
  if (extension === 'json') return false;
  if (extension === 'csv' || extension === 'tsv') {
    for await (const bytes of file.stream()) {
      signal?.throwIfAborted();
      if (bytes.includes(34)) return false;
    }
  }
  return true;
}

export async function assessmentSample(file, extension, limit, signal) {
  signal?.throwIfAborted();
  const total = file.size;
  if (total <= limit) return { stream:file.stream(), total, extension };
  const prefix = () => ({ stream:file.slice(0, limit).stream(), total, extension, partial:true });
  const width = Math.floor(limit / 4);
  if (!width || !await lineBased(file, extension, signal)) return prefix();

  // 覆盖开头、中间两处和结尾。按原始换行字节对齐后再解码，避免拆开 UTF-8 字符。
  const parts = [];
  for (let i = 0; i < 4; i++) {
    signal?.throwIfAborted();
    const start = Math.floor(i * (total - width) / 3);
    const bytes = new Uint8Array(await file.slice(start, start + width).arrayBuffer());
    const from = i === 0 ? 0 : bytes.indexOf(10) + 1;
    const to = i === 3 ? width : bytes.lastIndexOf(10) + 1;
    if ((i && !from) || to <= from) return prefix();
    parts.push(bytes.subarray(from, to));
  }
  return { stream:new Blob(parts).stream(), total, extension, partial:true, windows:true };
}
