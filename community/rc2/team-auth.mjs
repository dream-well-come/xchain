// 授权码只在本机文件与登录请求中出现。浏览器 cookie 是可撤销的随机会话号。
// 服务严格绑定本机端口，拒绝跨站 API、演示身份和客户端提供的其他角色标识。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { addressType, checkBalance, checkReceipt } from '../src/wallet-team.js';

const roles = ['seller','buyer','refund'];
const digest = s => createHash('sha256').update(s,'utf8').digest();
const isToken = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(value);
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isAmount = value => typeof value === 'string' && /^(0|[1-9]\d{0,15})$/.test(value) && BigInt(value) <= 2100000000000000n;
const fields = (obj, names) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.keys(obj).length === names.length && names.every(k => Object.hasOwn(obj,k));
export class TeamError extends Error {
  constructor(message, code=400) { super(message); this.code=code; }
}
export function reply(res, status, body) {
  res.setHeader('Content-Type','application/json; charset=utf-8');
  res.writeHead(status).end(JSON.stringify(body));
}
function reject(message, code) { throw new TeamError(message,code); }
async function jsonBody(req) {
  if (req.headers['content-type'] !== 'application/json') reject('需要 JSON 请求',415);
  const chunks = [];
  let len = 0;
  for await (const chunk of req) {
    len += chunk.length;
    if (len > 2048) reject('请求过大',413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { reject('请求格式有误'); }
}
function readRoles(file, valid, privateFile = false) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 8192 || (privateFile && (stat.mode & 0o077))) {
    throw Error('测试授权文件类型或权限不正确，请核对本机文件和 0600 权限');
  }
  let data;
  try { data = JSON.parse(readFileSync(file,'utf8')); } catch {}
  if (!fields(data,roles) || !roles.every(k=>valid(data[k])) || new Set(Object.values(data)).size !== roles.length) {
    throw Error('测试角色配置缺失、无效或重复');
  }
  return data;
}
// 每次登录都有独立的私聊绑定。只暴露失效状态，不传递 Cookie 或钱包信息，
// 也不能通过对端轮询延长本人的登录期限。
export function chatBinding(sessions, id, clock = Date.now) {
  const item = sessions.get(id);
  if (!item?.did || item.until <= clock()) reject('请重新登录后发起私聊',401);
  return item.chat ??= {
    get expired() { return sessions.get(id) !== item || item.until <= clock(); }
  };
}

export function teamAuth(home, port, clock = Date.now, elapsed = () => performance.now()) {
  if (!home || !isAbsolute(home) || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw Error('请指定团队钱包目录和服务端口');
  }
  const secrets = readRoles(join(home,'access.json'),isToken,true);
  const identities = readRoles(join(home,'identities.json'),isHash);
  const codes = roles.map(role=>({role,did:identities[role],hash:digest(secrets[role])}));
  const sessions = new Map();
  const pending = new WeakMap();
  const cookie = 'web3ai_team_' + port + '=';
  const attrs = '; HttpOnly; SameSite=Strict; Path=/api';
  const idle = 12 * 3600000;
  const origin = 'http://127.0.0.1:' + port;
  function idOf(headers) {
    const matches = (headers.cookie ?? '').split(';').map(s=>s.trim()).filter(s=>s.startsWith(cookie));
    if (matches.length === 1) return matches[0].slice(cookie.length);
  }
  function current(headers) {
    const id = idOf(headers);
    const item = sessions.get(id);
    if (!item || item.until <= clock()) {
      sessions.delete(id);
      reject('请先使用团队测试授权码登录',401);
    }
    item.until = clock()+idle;
    return {did:item.did, role:item.role};
  }
  function requireDid(headers, expected) {
    const {did} = current(headers);
    if (expected != null && did !== expected) reject('当前钱包身份已变化，请刷新页面',403);
    return did;
  }
  async function guard(req, res, file) {
    const h = req.headers;
    if ('http://' + h.host !== origin || h['x-demo-did'] != null ||
        (h.origin != null && h.origin !== origin) || (req.method !== 'GET' && h.origin !== origin) ||
        (h['sec-fetch-site'] && !['same-origin','none'].includes(h['sec-fetch-site']))) {
      reject('团队钱包仅接受当前工作台同源请求',403);
    }
    if (file === '/api/login') {
      if (req.method !== 'POST') reject('请使用 POST 登录',405);
      const input = await jsonBody(req);
      if (!fields(input,['token']) || !isToken(input.token)) reject('团队授权码无效',401);
      const hash = digest(input.token);
      const match = codes.filter(c=>timingSafeEqual(hash,c.hash))[0];
      if (!match) reject('团队授权码无效',401);
      const now = clock();
      for (const [id,item] of sessions) if (item.until <= now) sessions.delete(id);
      sessions.delete(idOf(h));
      if (sessions.size >= 128) reject('测试会话已满，请先退出其他浏览器会话',429);
      const id = randomBytes(32).toString('base64url');
      const {did,role} = match;
      sessions.set(id,{did,role,until:now+idle});
      res.setHeader('Set-Cookie',cookie + id + attrs);
      reply(res,200,{did,role});
      return true;
    }
    if (file === '/api/logout') {
      if (req.method !== 'POST') reject('请使用 POST 退出',405);
      if (!fields(await jsonBody(req),[])) reject('退出请求有误');
      sessions.delete(idOf(h));
      res.setHeader('Set-Cookie',cookie+attrs+'; Max-Age=0');
      reply(res,200,{loggedOut:true});
      return true;
    }
    const user = current(h);
    if (file === '/api/session') {
      if (req.method !== 'GET') reject('请使用 GET 查询身份',405);
      reply(res,200,user);
      return true;
    }
    if (!['GET','POST'].includes(req.method)) reject('请求方法不支持',405);
    // One deadline per HTTP request. Waiting for a write lock or another RPC never extends it.
    pending.set(h, {did:user.did, until:elapsed()+12000, req, res});
    return false;
  }
  function checkQueued(headers, expected) {
    const job = pending.get(headers);
    if (!job || job.did !== expected || job.req.aborted || job.res.destroyed || job.res.writableEnded ||
        elapsed() >= job.until) reject('请求已过期，请先核对原交易状态',503);
    requireDid(headers, expected);
  }
  return {guard,requireDid,checkQueued,close:()=>sessions.clear(),
    chatSession: headers => chatBinding(sessions,idOf(headers),clock)};
}

export function teamSummary(data, did) {
  // 对外只返回账户公开字段，杜绝附带签名原文、钱包存储位置或签名器。
  const {mode,network,connected,height,name,address,marketAddress,ordinary,market,available,reserved,pending} = data;
  if (data.did !== did || !Array.isArray(data.history) || !Array.isArray(data.unresolved)) reject('账户状态异常',503);
  const history = data.history.map(({txId,amount,height,confirmations})=>({txId,amount,height,confirmations}));
  const unresolved = data.unresolved.map(({txId,purpose})=>({txId,purpose}));
  return checkBalance({mode,network,connected,did,height,name,address,marketAddress,ordinary,market,
    available,reserved,pending,history,unresolved});
}

export async function walletAction(req, res, file, demo) {
  if (req.method !== 'POST') reject('请使用 POST 提交钱包操作',405);
  const op = file.slice('/api/wallet/'.length);
  const data = await jsonBody(req);
  const keys = op === 'retry' ? ['did','txId'] :
    op === 'send' ? ['did','amount','address','quoteId'] : ['did','amount','address'];
  if (!['send','quote','retry'].includes(op) || !fields(data,keys) || !isHash(data.did)) reject('钱包请求格式无效');
  const did = demo.team.requireDid(req.headers,data.did);
  delete data.did;
  if (op === 'retry' ? !isHash(data.txId) :
      !addressType(data.address) || !isAmount(data.amount) || data.amount === '0' ||
      (op === 'send' && !isHash(data.quoteId))) reject('请核对地址、金额及交易编号');
  const service = await demo.forRequest(req.headers);
  if (service.did !== did) reject('当前账户已变化',403);
  const result = await service.walletAction(op,data);
  if (op === 'quote') {
    const {address,amount,fee,change,total,quoteId} = result;
    if (address !== data.address || amount !== data.amount || !isHash(quoteId) ||
        ![fee,change,total].every(isAmount) || fee === '0' || BigInt(amount)+BigInt(fee)!==BigInt(total)) {
      reject('报价内容不完整，请重新核对',503);
    }
    reply(res,200,{address,amount,fee,change,total,quoteId});
  } else {
    const {txId,status} = checkReceipt(result,data.txId);
    reply(res,200,{txId,status});
  }
}

// The macOS recovery command probes from loopback without browser credentials.
export async function teamHealth(req, res, demo) {
  const h = req.headers;
  if (req.method !== 'GET' || req.socket.remoteAddress !== '127.0.0.1' ||
      h.host !== '127.0.0.1:4197' || h['x-web3ai-probe'] !== 'r9' ||
      ['origin','sec-fetch-site','cookie','authorization','x-demo-did','content-length','transfer-encoding']
        .some(key => h[key] !== undefined)) return reply(res,403,{ready:false});
  try {
    const {ready, network, height, claimantAgeMs} = await demo.teamHealth();
    if (ready !== true || network !== 'xctest2' || !Number.isSafeInteger(height) || height < 2073 ||
        !Number.isInteger(claimantAgeMs) || claimantAgeMs < 0 || claimantAgeMs > 30000) throw Error();
    reply(res,200,{ready,network,height,claimantAgeMs});
  } catch { reply(res,503,{ready:false}); }
}
