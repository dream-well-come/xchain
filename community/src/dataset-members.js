import { MAX_FILE_BYTES } from './fingerprint.js';

const invalid = () => { throw new Error('数据集目录或文件不完整，请重新选择本机生成的整包'); };
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// 仅接受 datasetFile 生成的 ZIP32 STORE。整包已核对指纹，此处只读目录和文件头。
export async function* datasetMembers(file, signal) {
  async function read(start, length) {
    signal?.throwIfAborted();
    if (start < 0 || start + length > file.size) invalid();
    const bytes = await file.slice(start, start + length).arrayBuffer();
    signal?.throwIfAborted();
    if (bytes.byteLength !== length) invalid();
    return new DataView(bytes);
  }
  if (!file?.size || file.size > MAX_FILE_BYTES) invalid();
  const end = await read(file.size - 22, 22);
  const count = end.getUint16(10, true), directory = end.getUint32(16, true);
  if (end.getUint32(0, true) !== 0x06054b50 || end.getUint32(4, true) || end.getUint16(20, true) ||
      !count || count === 65535 || count !== end.getUint16(8, true) ||
      directory + end.getUint32(12, true) !== file.size - 22) invalid();

  let offset = 0, cursor = directory, previous = '';
  const names = new Set();
  for (let i = 0; i < count; i++) {
    const entry = await read(cursor, 46);
    const length = entry.getUint16(28, true), size = entry.getUint32(20, true);
    const start = offset + 30 + length;
    if (entry.getUint32(0, true) !== 0x02014b50 || entry.getUint16(8, true) !== 0x800 ||
        entry.getUint16(10, true) || entry.getUint32(30, true) || entry.getUint16(34, true) ||
        entry.getUint32(42, true) !== offset || entry.getUint32(24, true) !== size ||
        !length || start + size > directory || cursor + 46 + length > file.size - 22) invalid();

    const local = await read(offset, 30 + length);
    const name = await read(cursor + 46, length);
    // 版本、编码、算法、CRC、长度、路径须与本地头逐字节吻合。
    if (local.getUint32(0, true) !== 0x04034b50 ||
        new Uint8Array(local.buffer, 4, 26).some((v, j) => v !== entry.getUint8(j + 6)) ||
        new Uint8Array(local.buffer, 30).some((v, j) => v !== name.getUint8(j))) invalid();
    let path;
    try { path = utf8.decode(name); } catch { invalid(); }
    const key = path.toLowerCase();
    if (path <= previous || path !== path.normalize('NFC') || names.has(key) ||
        path.split('/').some(p => !p || /[. ]$|[\x00-\x1f\\:*?"<>|]|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p))) invalid();
    previous = path;
    names.add(key);
    offset = start + size;
    cursor += 46 + length;
    if (i === count - 1) {
      if (offset !== directory || cursor !== file.size - 22) invalid();
      for (const name of names) {
        for (let j = name.indexOf('/'); j >= 0; j = name.indexOf('/', j + 1)) {
          if (names.has(name.slice(0, j))) invalid();
        }
      }
    }
    yield new File([file.slice(start, offset)], path);
  }
}
