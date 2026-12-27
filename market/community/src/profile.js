import { jsonRows, tableRows } from './quality.js';
import { redact, sensitiveField } from './summary.js';

// 只清除标签和本段取值，保留逗号或分号后的业务描述。NFKC 会统一全角数字与冒号。
const personalValue = /(?:姓[ \t]*名|联系人|用户名|(?:居民)?身份证(?:件)?(?:号码?)?|证件号码?|住址|(?:联系|家庭|通讯|居住|收货|详细)?地址|(?:银行|登录|支付|用户)?[账帐][号户]|银行卡(?:号码?)?|卡号|钱包|手机号(?:码)?|电话(?:号码?)?|邮箱|授权码|口令|cookie|authorization|access[_ -]?key|pwd|full[_ -]?name|account[_ -]?(?:id|number)|card[_ -]?(?:no|number)|address)["'”’]*[ \t:=为是叫\-]+[^,;。!?\r\n]*/gi;
// 身份证和银行卡常有分组空格或短横线。按组长匹配，避免将相邻日期或金额拼成号码。
const privateNumber = /(?<!\d)(?:\d{6}[ -]?\d{8}[ -]?\d{3}[\dXx]|\d{6}[ -]?\d{6}[ -]?\d{3}|(?:\d{4}[ -]){3}\d{4}(?:[ -]?\d{3})?|\d{4}[ -]\d{6}[ -]\d{5}|\d{15,19})(?!\d)/g;

// 在截断和抽样之前处理完整字符串，避免从长凭据中间截出未遮盖的片段。
function scrub(text) {
  return redact(text.normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
    .replace(/(?:0x)?[0-9a-f]{32,}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/gi, ' ')
    .replace(personalValue, ' ').replace(privateNumber, ' '))
    .replace(/(?:https?:\/\/|file:\/+|ftp:\/\/|www\.|did:|sha256:|(?:dataset|stream)-v1:)[^\s,。;]*/gi, ' ')
    .replace(/(?<![a-z\d-])[a-z\d-]{1,63}\.[a-z]{2,12}\b[^\s,。;]*|(?:[a-z]:|(?<!\d))[\\/][^\s,。;]*/gi, ' ')
    .replace(/\*{3}|<\|[^|]*\|>|[\u0000-\u001f]/g, ' ')
    .replace(/^[\s,;。!?'"“”]+/, '')
    .replace(/\s+/g, ' ').trim();
}

export function cleanText(text, max = 300) {
  return typeof text === 'string' && Number.isSafeInteger(max) && max > 0 ? scrub(text).slice(0, max).toWellFormed() : '';
}

const personal = /姓名|证件|住址|地址|联系人|账号|账户|银行卡|卡号|钱包|指纹|口令|用户编?号|用户ID|(?:user|full|first|last)[ _-]?(?:id|name)|address|wallet|cookie|passwd|credential|card[_ -]?(?:number|no)|(?:^|[ _-])(?:did|pwd|name|uuid|ip|url|path)($|[ _-])/i;

function safeField(name) {
  if (!name || name.length > 32) return false;
  const key = name.normalize('NFKC').trim();
  return /\p{L}/u.test(key) && /^[\p{L}\p{N} _%.()-]+$/u.test(key) &&
    !sensitiveField.test(key) && !personal.test(key) && scrub(key) === key;
}

function valueType(value) {
  if (value == null) return '';
  if (typeof value === 'number' || JSON.isRawJSON?.(value)) return '数值';
  if (typeof value === 'object') return '嵌套';
  const word = String(value).trim();
  if (!word) return '';
  if (/^(?:true|false)$/i.test(word)) return '布尔';
  if (/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(word)) return '数值';
  if (/^\d{4}[-/]\d{1,2}(?:[-/]\d{1,2})?(?:[ T][\d:.+-]+Z?)?$/.test(word)) return '日期';
  return '文本';
}

// 仅统计明确表示业务月份的字段。按年去重，不保留日期、时间戳或任何一条记录。
function addMonth(years, value) {
  const match = /^(\d{4})[-/](0?[1-9]|1[0-2])$/.exec(String(value).trim());
  if (!match) return false;
  const [, year, month] = match;
  if (!years.has(year)) years.set(year, new Set());
  years.get(year).add(Number(month));
  return true;
}

// CSV 用列位置区分字段，JSON 只遍历本条实际出现的键。未出现的键也计入缺失数。
export function columnProfile(format, includeCells = false, matchText) {
  const columns = new Map(), years = new Map();
  let month, valid = true, count = 0;
  function register(key, name) {
    const column = safeField(name) ? { name: name.trim(), type: '', filled: 0 } : null;
    columns.set(key, column);
    if (!month && column && /^(月份|年月|统计月份|交易月份|销售月份|month|year_month)$/i.test(column.name)) month = column;
  }
  function record(c, value, cells) {
    if (!c) return;
    const type = valueType(value);
    if (!type) return;
    if (c === month && valid) valid = type === '日期' && addMonth(years, value);
    // 逐行语义分析须另行选择。仅保留非敏感列的标量，跳过可能含私有字段的嵌套对象。
    if (cells && typeof value !== 'object') {
      const text = scrub(String(value));
      if (text) cells.push(c.name + '=' + text);
    }
    if (type === '文本') matchText?.(value);
    c.filled++;
    c.type = !c.type || c.type === type ? type : '混合';
  }
  function add(row, header) {
    const cells = includeCells ? [] : null;
    if (header) {
      if (!count) header.forEach((name, i) => register(i, name));
      for (let i = 0; i < row.length; i++) record(columns.get(i), row[i], cells);
    } else {
      for (const key of Object.keys(row)) {
        if (!columns.has(key)) register(key, key);
        record(columns.get(key), row[key], cells);
      }
    }
    count++;
    return cells?.join('，');
  }
  function finish() {
    const cols = [...columns.values()].filter(Boolean);
    if (!count || !cols.length) return null;
    const report = { format, fields: cols.map(c => c.name), count, types: cols.map(c => c.type || '空'),
      missing: cols.map(c => count - c.filled) };
    if (valid && years.size) {
      const sorted = [...years.keys()].sort();
      report.coverage = month.name + '列覆盖' + (sorted.length <= 4
        ? sorted.map(year => year + '年' + years.get(year).size + '个月').join('、')
        : sorted[0] + '年至' + sorted.at(-1) + '年间共' + sorted.reduce((n, y) => n + years.get(y).size, 0) + '个月');
    }
    return report;
  }
  return { add, finish };
}

export function localProfile(source) {
  const { text, extension } = source ?? {};
  if (typeof text !== 'string' || !text.trim() || typeof extension !== 'string') return null;
  const format = extension.toUpperCase();
  if (['TXT', 'MD', 'LOG'].includes(format)) {
    const excerpt = scrub(text);
    return /[\p{L}\p{N}]/u.test(excerpt) ? { format, fields: [], excerpt } : null;
  }
  const json = ['JSON', 'JSONL', 'NDJSON'].includes(format);
  if (!json && !['CSV', 'TSV'].includes(format)) return null;
  try {
    const input = text.replace(/^\uFEFF/, '');
    const rows = json ? jsonRows(input, format !== 'JSON') : tableRows(input, format === 'CSV' ? ',' : '\t');
    const header = json ? null : rows.next().value ?? [];
    if (header && (header.includes('') || new Set(header).size !== header.length)) return null;
    const profile = columnProfile(format);
    for (const row of rows) {
      if (json && (!row || typeof row !== 'object' || Array.isArray(row) || JSON.isRawJSON?.(row))) return null;
      profile.add(row, header);
    }
    return profile.finish();
  } catch { return null; }
}
