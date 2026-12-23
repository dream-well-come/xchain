import { SHA256 } from './sha256.js';

// 单个挂单对应一份可交付的文件、数据集 ZIP 或流快照。
export const MAX_FILE_BYTES = 2 ** 31;
const utf8 = new TextEncoder();
const hash = async bytes => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const block = 256 * 1024;
const chunk = 2 * 1024 * 1024;

async function* slices(blob, signal) {
  for (let i = 0; i < blob.size; i += chunk) {
    signal?.throwIfAborted();
    const part = await blob.slice(i, i + chunk).arrayBuffer();
    signal?.throwIfAborted();
    yield new Uint8Array(part);
  }
}

// 保持标准 SHA-256，切片仅用于限定读取时的内存，不改变摘要。
export async function hashBlob(blob, signal) {
  signal?.throwIfAborted();
  if (blob.size <= chunk) {
    const digest = await hash(await blob.arrayBuffer());
    signal?.throwIfAborted();
    return hex(digest);
  }
  const sha = new SHA256();
  for await (const bytes of slices(blob, signal)) sha.update(bytes);
  return sha.hex();
}

// 固定 256 KiB 分块，H0 = 32 个零字节，Hi = SHA256(Hi-1 || 完整块)。
// 快照绑定总字节数、当前链头与未满块。做快照不会切断流，也不受网络分包影响。
export function createStreamFingerprint() {
  const buffer = new Uint8Array(32 + block);
  let used = 0, size = 0, writing = false;
  async function append(bytes) {
    if (!(bytes instanceof Uint8Array)) throw new Error('流式指纹需要字节数据');
    if (writing) throw new Error('请按顺序追加数据');
    if (size + bytes.length > MAX_FILE_BYTES) throw new Error('单次快照不能超过 2 GiB');
    writing = true;
    try {
      while (bytes.length) {
        const count = Math.min(block - used, bytes.length);
        buffer.set(bytes.subarray(0, count), 32 + used);
        bytes = bytes.subarray(count);
        size += count;
        used += count;
        if (used === block) {
          buffer.set(await hash(buffer));
          used = 0;
        }
      }
    } finally {
      writing = false;
    }
  }
  async function snapshot() {
    if (writing) throw new Error('请等待当前数据写入完成');
    if (!size) throw new Error('数据流为空');
    const header = utf8.encode('DataSovereign/stream-v1\0' + size + '\0');
    const bytes = new Uint8Array(header.length + 32 + used);
    bytes.set(header);
    bytes.set(buffer.subarray(0, 32 + used), header.length);
    return 'stream-v1:' + hex(await hash(bytes));
  }
  return { append, snapshot };
}

export async function fingerprintOf(file, kind = 'sha256', signal, stream = null) {
  if (!file?.size) throw new Error('文件为空，请重新选择');
  if (file.size > MAX_FILE_BYTES) throw new Error('单个文件不能超过 2 GiB');
  signal?.throwIfAborted();
  if (kind === 'stream-v1') {
    stream ??= createStreamFingerprint();
    for await (const bytes of file.stream()) {
      signal?.throwIfAborted();
      await stream.append(bytes);
    }
    return stream.snapshot();
  }
  if (kind === 'link-v1') {
    if (file.size > 8192) throw new Error('链接过长');
    file = new Blob(['DataSovereign/link-v1\0', file]);
  } else if (kind === 'dataset-v1') file = new Blob(['DataSovereign/dataset-v1\0', file]);
  else if (kind !== 'sha256') throw new Error('不支持的数据指纹格式');
  return kind + ':' + await hashBlob(file, signal);
}

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n;
});

export async function crc32(file, signal) {
  let crc = -1;
  for await (const bytes of slices(file, signal)) {
    for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
  }
  return (crc ^ -1) >>> 0;
}

function header(size, magic) {
  const view = new DataView(new ArrayBuffer(size));
  view.setUint32(0, magic, true);
  return view;
}

// 生成确定性的 ZIP32（STORE），仅含相对路径和原始内容。固定日期，不写本机元数据。
export async function datasetFile(files, signal) {
  signal?.throwIfAborted();
  if (!files.length || files.length >= 65535) throw new Error('数据集需包含 1 至 65,534 个文件');
  const names = new Set();
  let size = 22;
  const entries = Array.from(files, file => {
    const path = (file.webkitRelativePath || file.name).normalize('NFC');
    const parts = path.split('/');
    if (parts.some(p => !p || /[. ]$|[\x00-\x1f\\:*?"<>|]|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p))) {
      throw new Error('文件名或相对路径不安全，请更名后重新选择');
    }
    // 省略选择器返回的最外层本地文件夹名，保留其内部的层级。
    const relative = file.webkitRelativePath && parts.length > 1 ? parts.slice(1).join('/') : path;
    const key = relative.toLowerCase();
    if (names.has(key)) throw new Error('数据集包含重复路径，请更名后重新选择');
    names.add(key);
    const name = utf8.encode(relative);
    if (name.length > 65535) throw new Error('相对路径过长');
    size += 76 + 2 * name.length + file.size;
    if (size > MAX_FILE_BYTES) throw new Error('数据集打包后不能超过 2 GiB');
    return { relative, name, file };
  });
  for (const path of names) {
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      if (names.has(path.slice(0, i))) throw new Error('同一路径不能既是文件又是文件夹');
    }
  }
  entries.sort((a, b) => a.relative < b.relative ? -1 : 1);
  const data = [], directory = [];
  let offset = 0;
  for (const { file, name } of entries) {
    signal?.throwIfAborted();
    const local = header(30, 0x04034b50);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x800, true); // UTF-8
    local.setUint16(12, 0x21, true); // 1980-01-01
    local.setUint32(14, await crc32(file, signal), true);
    local.setUint32(18, file.size, true);
    local.setUint32(22, file.size, true);
    local.setUint16(26, name.length, true);
    data.push(local, name, file);
    const central = header(46, 0x02014b50);
    central.setUint16(4, 20, true);
    new Uint8Array(central.buffer).set(new Uint8Array(local.buffer, 4), 6);
    central.setUint32(42, offset, true);
    directory.push(central, name);
    offset += 30 + name.length + file.size;
  }
  const end = header(22, 0x06054b50);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, size - 22 - offset, true);
  end.setUint32(16, offset, true);
  return new File([...data, ...directory, end], 'dataset.zip', { type: 'application/zip' });
}
