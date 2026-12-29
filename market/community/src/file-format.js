import { crc32, protectiveZip } from './fingerprint.js';

// 钱包仍只收小写短后缀。单件原名仅限本机加密副本和订单双方的加密通道。
const allowed = new Set([
  'csv','tsv','txt','json','jsonl','ndjson','geojson','md','log','yaml','yml','toml',
  'psv','json5','jsonld','srt','vtt','gpx','topojson','arff','fasta','fastq','fits',
  'parquet','arrow','feather','avro','orc','sqlite','sqlite3','h5','hdf5','nc','npy','npz',
  'db','dbf','duckdb','dta','sav','sas7bdat','mat','dcm','nii',
  'pdf','docx','pptx','xlsx','png','jpg','jpeg','webp','gif','bmp','tif','tiff','avif','heic','heif',
  'mp3','m4a','wav','aac','flac','ogg','mp4','webm','mkv','mov','avi','m4v',
  'zip','7z','rar','tar','gz','tgz','bz2','xz','zst'
]);

export const safeExtension = ext => allowed.has(ext) ? ext : 'bin';

// 仅接受可跨平台另存的单段名称。拒绝路径、设备名、双向控制符及变体，不截断后缀。
export function safeFileName(value) {
  if (typeof value !== 'string' || !value || value.length > 255) return;
  const name = value.normalize('NFC');
  if (/^[.\s-]|[.\s]$|[\/\\:*?"<>|\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]|^(?:con|prn|aux|nul|com\d|lpt\d)\s*(?:\.|$)/iu.test(name.normalize('NFKC')) ||
      new TextEncoder().encode(name).length > 255) return;
  return name;
}

export function sourceExtension(name) {
  if (typeof name !== 'string' || /[\p{Cc}\p{Cf}\/\\:]/u.test(name)) return 'bin';
  return safeExtension(/^.+\.([a-z0-9]{1,8})$/i.exec(name)?.[1].toLowerCase());
}

export function downloadName(title, name) {
  const ext = sourceExtension(name);
  const base = title.toLowerCase().endsWith('.' + ext) ? title.slice(0, -ext.length - 1) : title;
  const stem = [...base.replace(/[^\p{L}\p{N}_-]+/gu, '_')].slice(0,64).join('');
  return (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem) ? '_' + stem : stem || 'data') + '.' + ext;
}

// 只对已解密并校验指纹的下载副本打包。绝不修改本机原件、订单指纹或补发密文。
export async function prepareDownload(file, title, signal, meter) {
  signal?.throwIfAborted();
  const ext = sourceExtension(file.name);
  const original = safeFileName(file.fileName);
  if (ext !== 'bin' && (!original || sourceExtension(original) === ext)) {
    const name = original || downloadName(title, file.name);
    return { blob: file, name, warning: '' };
  }
  const warning = '格式未知、受限或与内容不符，已打包为 ZIP。original.bin 保留原始字节，请核实来源和格式，勿直接运行或启用宏。';
  const note = '原文件名：' + (original || '未提供') + '\r\n' + warning + '\r\n';
  const blob = await protectiveZip(file, note, signal, meter);
  signal?.throwIfAborted();
  return { blob, name: downloadName(title + '_安全封装', 'data.zip'), warning };
}

const office = new Map([
  ['docx', ['word/document.xml','wordprocessingml.document']],
  ['pptx', ['ppt/presentation.xml','presentationml.presentation']],
  ['xlsx', ['xl/workbook.xml','spreadsheetml.sheet']],
]);
const manifest = '[content_types].xml';
const utf8 = new TextDecoder('utf-8', {fatal:true});

// 只读取 ZIP32 目录和类型清单。限制读入与实际解压的字节数，不展开正文或嵌入文件。
async function readTypes(blob, entry, signal) {
  if (entry.size > 512 * 1024 || blob.size > 512 * 1024) return;
  let stream = blob.stream();
  if (entry.method === 8) stream = stream.pipeThrough(new DecompressionStream('deflate-raw'));
  const data = new Uint8Array(entry.size);
  let n = 0;
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    if (n + chunk.length > data.length) return;
    data.set(chunk, n);
    n += chunk.length;
  }
  if (n !== data.length || await crc32(new Blob([data]),signal) !== entry.crc) return;
  return utf8.decode(data);
}

async function officeType(file, signal) {
  if (file.size < 52) return;
  const read = async (start, count) => {
    signal?.throwIfAborted();
    return new DataView(await file.slice(start, start + count).arrayBuffer());
  };
  if ((await read(0,4)).getUint32(0,true) !== 0x04034b50) return;
  const tail = await read(Math.max(0, file.size - 65557), 65557);
  let pos = tail.byteLength - 22;
  while (pos >= 0 && tail.getUint32(pos,true) !== 0x06054b50) pos--;
  if (pos < 0) return;
  const end = new DataView(tail.buffer,pos);
  if (end.getUint32(4,true) || end.getUint16(20,true) !== end.byteLength - 22) return;
  const count = end.getUint16(10,true), size = end.getUint32(12,true), offset = end.getUint32(16,true);
  if (!count || count > 16384 || end.getUint16(8,true) !== count || size > 2 * 1024 ** 2 ||
      offset + size !== file.size - end.byteLength) return;
  const dir = await read(offset,size), entries = new Map();
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > size || dir.getUint32(p,true) !== 0x02014b50) return;
    const flags = dir.getUint16(p+8,true), method = dir.getUint16(p+10,true);
    const len = dir.getUint16(p+28,true), start = dir.getUint32(p+42,true), bytes = dir.getUint32(p+20,true);
    if (flags & 1 || ![0,8].includes(method) || !len || p + 46 + len > size || start + 30 + len + bytes > offset) return;
    const name = utf8.decode(new Uint8Array(dir.buffer,p+46,len)).toLowerCase();
    if (entries.has(name) || /[\\:\p{Cc}\p{Cf}]|^\/|(^|\/)\.\.?\/|vbaproject|activex|macrosheets/u.test(name)) return;
    entries.set(name,{start, len, flags, method, bytes, size:dir.getUint32(p+24,true), crc:dir.getUint32(p+16,true)});
    p += 46 + len + dir.getUint16(p+30,true) + dir.getUint16(p+32,true);
  }
  const choices = [...office].filter(([, [path]]) => entries.has(path));
  if (p !== size || choices.length !== 1 || !entries.has(manifest) || !entries.has('_rels/.rels')) return;
  const [[ext,[main,kind]]] = choices;
  let xml;
  for (const name of [manifest, main, '_rels/.rels']) {
    const e = entries.get(name);
    const header = await read(e.start,30+e.len);
    if (header.getUint32(0,true) !== 0x04034b50 || header.getUint16(6,true) !== e.flags ||
        header.getUint16(8,true) !== e.method || header.getUint16(26,true) !== e.len ||
        utf8.decode(new Uint8Array(header.buffer,30)).toLowerCase() !== name) return;
    const start = e.start + 30 + e.len + header.getUint16(28,true);
    if (!e.size || !e.bytes || start + e.bytes > offset || (!(e.flags & 8) &&
        (header.getUint32(14,true) !== e.crc || header.getUint32(18,true) !== e.bytes ||
        header.getUint32(22,true) !== e.size))) return;
    if (name === manifest) xml = await readTypes(file.slice(start,start+e.bytes), e, signal);
  }
  if (!xml || /<!|macroEnabled|vbaProject|activeX|macroSheet/i.test(xml) ||
      !/<Types\b[^<>]*>/.test(xml) || !/<\/Types>\s*$/.test(xml)) return;
  const types = (xml.match(/<Override\b[^<>]*>/g) || []).filter(tag =>
    /\sPartName\s*=\s*["']([^"']+)["']/.exec(tag)?.[1] === '/' + main);
  if (types.length !== 1) return;
  const mime = /\sContentType\s*=\s*["']([^"']+)["']/.exec(types[0])?.[1];
  if (mime === 'application/vnd.openxmlformats-officedocument.' + kind + '.main+xml') return ext;
}

// 旧签单可能只有 bin。只在解密且指纹通过后为下载副本恢复后缀，不改签单和本机凭据。
export async function verifiedDownload(file, ext, signal) {
  signal?.throwIfAborted();
  if (ext !== 'bin' && !office.has(ext)) return file;
  let type;
  try { type = await officeType(file, signal); } catch { /* 无法可靠识别时保留原字节 */ }
  signal?.throwIfAborted();
  const name = 'data.' + (type && (ext === 'bin' || type === ext) ? type : 'bin');
  return name === file.name ? file : new File([file], name, { type:'application/octet-stream' });
}
