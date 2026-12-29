import { fingerprintOf, MAX_FILE_BYTES } from './fingerprint.js';
import { isDatasetZip } from './dataset-members.js';

const MiB = 1024 * 1024;
// 32 MiB 用于原件抽样与显式下载，2 MiB 用于预读和小文件文本缓存。
export const MAX_READ_BYTES = 32 * MiB;
export const MAX_TEXT_BYTES = 2 * MiB;
export const AUTO_BYTES = 16 * MiB;
const tooLarge = '直链读取最多 32 MiB，请改用「仅传链接」或下载后选择本地文件';
const html = '这是网页，请提供可直接下载的文件链接';
const empty = '文件为空，请重新选择';
let dataOrigins;
export function configureDataOrigins(origins) {
  dataOrigins = new Set(origins);
}
const textTypes = new Map([
  ['text/csv', 'csv'], ['text/tab-separated-values', 'tsv'], ['application/json', 'json'],
  ['application/x-ndjson', 'ndjson'], ['text/plain', 'txt'], ['text/markdown', 'md'],
]);

const extensionOf = name => name.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase() ?? '';
// 直链下载得到的候选名称可能含 URL 令牌，不随本地单件原名一起交付。
const remoteFiles = new WeakSet();
export const isRemoteFile = file => remoteFiles.has(file);

export async function readFile(file, kind = 'auto', { signal, stream, part, meter } = {}) {
  if (!file?.size) throw new Error(empty);
  if (file.size > MAX_FILE_BYTES) throw new Error('单个文件不能超过 2 GiB');
  const { name, size } = file;
  const extension = extensionOf(name);
  if (kind === 'auto') kind = extension === 'zip' && await isDatasetZip(file, signal) ? 'dataset-v1' : 'sha256';
  // 指纹基于原始字节，保留 BOM、换行方式等差别。
  const fingerprint = await fingerprintOf(part ?? file, kind, signal, stream, meter);
  const data = { fingerprint, name, size, extension };
  if (kind === 'dataset-v1') data.note = '已计算整包指纹。评估时将逐份检查支持的文件。';
  else if (!['csv', 'tsv', 'json', 'jsonl', 'ndjson', 'txt', 'md', 'log'].includes(extension)) {
    data.note = '暂不支持此格式的内容评估，可手动填写说明';
  } else if (size <= MAX_TEXT_BYTES) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      if (!/[\x00-\x08\x0b\x0e-\x1f]/.test(text)) data.text = text;
    } catch { /* 非 UTF-8 仍可按指纹挂单 */ }
    if (data.text == null) data.note = '无法识别为 UTF-8 文本，可手动填写说明';
  }
  // 评估时按需流式读取，文件引用不随元数据复制或序列化。
  return Object.defineProperty(data, 'file', { value: file });
}

// 仅校验地址。链接交付不做网络请求，不移除网盘片段或改写仓库路径。
export function deliveryURL(input) {
  if (typeof input !== 'string' || input.length > 2048 || !/^https:\/\//i.test(input) || /[\s\\\x00-\x1f\x7f]/.test(input)) {
    throw new Error('请提供不含空格的公开 HTTPS 地址，最多 2048 字符');
  }
  const url = publicLink('cloud', input, true);
  if (url.href.length > 2048) throw new Error('链接过长');
  return url.href;
}

function publicLink(kind, input, preserve = false) {
  if (!['cloud', 'repo'].includes(kind)) throw new Error('请选择链接来源');
  const url = URL.parse(input);
  const host = url?.hostname.replace(/\.+$/, '');
  if (!host?.includes('.') || url.protocol !== 'https:' || url.username || url.password ||
      /\.\d+$|\.(?:localhost|local|internal|localdomain)$/.test(host)) {
    throw new Error('请使用公开的 HTTPS 文件直链');
  }
  if (preserve) return url;
  url.hash = '';
  if (kind === 'repo' && host === 'github.com' && /^\/[^/]+\/[^/]+\/blob\/[^/]+\/.+/.test(url.pathname)) {
    url.host = 'raw.githubusercontent.com';
    url.pathname = url.pathname.replace(/^(\/[^/]+\/[^/]+)\/blob\//, '$1/');
    url.search = '';
  }
  return url;
}

function downloadName(url, type) {
  let name = url.pathname.split('/').pop() || 'download';
  try { name = decodeURIComponent(name).split(/[\\/]/).pop() || 'download'; } catch { /* 保留编码名 */ }
  // 下载接口路径可能只包含临时标识，避免把标识作为候选数据名。
  if (!name.includes('.')) name = textTypes.has(type) ? 'download.' + textTypes.get(type) : 'download';
  return name;
}

// 只在等待网络时计时，模型推理和本机分析不会占用下载时限。
async function remote(kind, input, mode, signal, limit = MAX_TEXT_BYTES) {
  const url = publicLink(kind, input);
  if (dataOrigins && !dataOrigins.has(url.origin)) {
    throw new Error('本站未开放该来源的在线读取。可下载后选择本地文件评估，或仅传链接。');
  }
  const prefix = mode === 'prefix';
  const stop = new AbortController();
  let reader;
  const cancel = () => {
    reader?.cancel().catch(() => {});
    stop.abort();
  };
  const fail = (message = '读取失败，请检查直链、跨域权限和网络，或改选本地文件') => {
    cancel();
    if (signal?.aborted) throw new DOMException('已取消读取', 'AbortError');
    throw new Error(message);
  };
  async function receive(operation) {
    if (signal?.aborted) fail();
    const timer = setTimeout(cancel, 30000);
    signal?.addEventListener('abort', cancel);
    try {
      const result = await operation();
      if (!stop.signal.aborted) return result;
    } catch { /* 不透出来源地址和签名参数 */ }
    finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
    fail();
  }
  const response = await receive(() => fetch(url, {
    credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
    headers: prefix ? { Range: 'bytes=0-' + (limit - 1) } : {},
  }));
  reader = response.body?.getReader();
  const range = response.status === 206;
  const headers = response.headers;
  if (!reader || (range ? !prefix : response.status !== 200 || headers.has('content-range'))) fail();
  const type = headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
  if (type === 'text/html' || type === 'application/xhtml+xml') fail(html);
  const name = downloadName(url, type), extension = extensionOf(name);

  // 跨域可隐藏 Content-Encoding。压缩长度由浏览器校验，不能和已解压的流比较。
  const encoding = headers.get('content-encoding');
  const encoded = encoding ? encoding.toLowerCase() !== 'identity' : response.type === 'cors' && !range;
  let length;
  if (!encoded && headers.has('content-length')) {
    const value = headers.get('content-length');
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) fail();
    length = Number(value);
  }
  let total = range ? undefined : length;
  // 跨域可能未暴露 Content-Range。此时 206 只能算局部内容，不能生成原件。
  if (range && headers.has('content-range')) {
    const parts = /^bytes 0-(\d+)\/(\d+|\*)$/i.exec(headers.get('content-range'));
    if (!parts || encoded) fail();
    const span = Number(parts[1]) + 1;
    if (parts[2] !== '*') total = Number(parts[2]);
    if (span > limit || (length != null && length !== span) ||
        (total != null && (!Number.isSafeInteger(total) || total < span))) fail();
    length = span;
  }
  if (mode === 'file' && length > MAX_READ_BYTES) fail(tooLarge);
  let size = 0;
  async function next() {
    const { done, value } = await receive(() => reader.read());
    if (!done) size += value.byteLength;
    if (length != null && (size > length || (done && size !== length))) fail('文件长度与声明不符，读取未完成');
    if (mode === 'file' && size > MAX_READ_BYTES) fail(tooLarge);
    if (done && !size) fail(empty);
    return value;
  }

  const chunks = [];
  let partial = range && (total == null || total !== length);
  let checked = false;
  for (;;) {
    const chunk = await next();
    if (!checked && (!chunk || size >= 512)) {
      const head = new Blob(chunk ? [...chunks, chunk.subarray(0, 512)] : chunks).slice(0, 512);
      if (/^\s*<(?:!doctype\s+html|html|head|body)\b/i.test(await head.text())) fail(html);
      if (signal?.aborted) fail();
      checked = true;
    }
    if (!chunk) break;
    // 服务器忽略 Range 时仍限制评估内容。长度未知且刚好到边界时等待 EOF 确认。
    if (prefix && (size > limit || (size === limit && length > limit))) {
      chunks.push(chunk.slice(0, chunk.length - (size - limit)));
      partial = true;
      cancel();
      break;
    }
    chunks.push(chunk);
    if (mode === 'full' && size >= 512) break;
  }
  if (mode === 'full') {
    const stream = new ReadableStream({
      async pull(controller) {
        if (signal?.aborted) fail();
        const chunk = chunks.shift() ?? await next();
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      },
      cancel,
    }, { highWaterMark: 0 });
    return { stream, extension, partial: false, total };
  }
  const file = new File(chunks, name, { type });
  remoteFiles.add(file);
  if (mode === 'file') return file;
  return { stream: file.stream(), extension, size: file.size, total: partial ? total : file.size, partial,
    ...(partial ? { prefix: file } : { file }) };
}

export function openAssessment(kind, input, { full = false, signal, auto = false } = {}) {
  return remote(kind, input, full ? 'full' : 'prefix', signal, auto ? AUTO_BYTES : MAX_TEXT_BYTES);
}

export function fetchFile(kind, input, signal) {
  return remote(kind, input, 'file', signal);
}
