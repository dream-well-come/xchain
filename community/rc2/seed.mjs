// Public mode is explicit. The sole upstream is the local TLS terminator.
// Never derive trust, a signing domain or an extension path from a request.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { join, resolve, isAbsolute } from 'node:path';
import { suiteRoot } from './suite.mjs';
import { walletBuilds } from '../src/wallet-release.js';
import { TeamError } from './team-auth.mjs';
import { isSite } from '../src/mindpack-entry.js';

const localTool = 'http://127.0.0.1:4789';
function check(ok, msg) { if (!ok) throw Error(msg); }

export function siteOrigin(value) {
  check(isSite(value), '请使用完整的小写 HTTPS 站点来源，不含路径、端口或末尾斜杠');
  return value;
}

function origins(raw, tool = false) {
  const values = raw ? raw.split(',').map(x => x.trim()) : [];
  check(values.length <= 32 && values.every(x => (tool && x === localTool) || siteOrigin(x)), '站点列表无效');
  return [...new Set(values)];
}

export function seedConfig(env, provider, store) {
  if (env.WEB3AI_PUBLIC_ORIGIN === undefined) return null;
  const root = suiteRoot(env);
  const origin = siteOrigin(env.WEB3AI_PUBLIC_ORIGIN);
  const host = new URL(origin).host;
  check(env.WEB3AI_PLUGIN === 'team' && !env.WEB3AI_TEAM && env.WEB3AI_CLAIM_HOME === undefined &&
    !env.WEB3AI_TEAM_ADAPTER && (env.WALLET_ISOLATED ?? '0') === '0' && /^[1-9]\d{3,4}$/.test(env.PORT) &&
    Number(env.PORT) >= 1024 && Number(env.PORT) <= 65535 &&
    provider && resolve(provider) === join(root,'scripts/team/lite_site.py') &&
    isAbsolute(env.WEB3AI_LITE_HOME || '') && store === join(env.WEB3AI_LITE_HOME,'board.db'),
    '公开站点须使用团队插件、独立数据目录和受信任的团队适配器，请检查端口和领款进程隔离');
  const toolOrigins = origins(env.WEB3AI_TOOL_ORIGINS ?? localTool, true);
  const modelOrigins = origins(env.WEB3AI_MODEL_ORIGINS);
  const dataOrigins = origins(env.WEB3AI_DATA_ORIGINS);
  check(![...toolOrigins,...modelOrigins,...dataOrigins].includes(origin), '外部服务和社区不能同源');
  const directory = env.WEB3AI_WALLET_DIR || join(root,'.stage/seed-wallet',host);
  check(isAbsolute(directory), '站点插件目录须为绝对路径');
  const { id, file, sha256, origin: site } = JSON.parse(readFileSync(join(directory,'release.json'),'utf8'));
  check(id === walletBuilds.team.id && site === origin && file === walletBuilds.team.file &&
    /^[a-f0-9]{64}$/.test(sha256) && sha256 !== walletBuilds.team.sha256, '钱包与本站不匹配');
  const archive = readFileSync(join(directory,file));
  check(createHash('sha256').update(archive).digest('hex') === sha256, '站点钱包校验失败');
  const wallet = { id, file, sha256 };
  const ice = seedIce(env);
  return { origin, host, archive, wallet, ice, modelOrigins,
    publicConfig: {origin, toolOrigins, allowUserTools:env.WEB3AI_TOOL_ORIGINS === undefined, wallet, modelOrigins, dataOrigins, relayOnly:!!env.WEB3AI_TURN_URL} };
}

export function privateBoard(home) {
  check(realpathSync(home) === home, '请使用真实数据目录');
  for (const name of ['', 'seed.json','chain.db','board.db','board.db-wal','board.db-shm','board.db-journal']) {
    const info = lstatSync(join(home,name), {throwIfNoEntry:false});
    if (!info && name.startsWith('board.db')) continue;
    check(info && info.uid === process.getuid() && !(info.mode & 0o077) &&
      (name ? info.isFile() && info.nlink === 1 : info.isDirectory()), '请先用专属账号初始化私有目录并核对文件权限');
  }
}

export function workerEnv(env) {
  const allow = ['PATH','HOME','LANG','SSH_AUTH_SOCK','XCHAIN_PYTHON','XCHAIN_OPENSSL_LIB','PORT',
    'WEB3AI_SUITE_ROOT','WEB3AI_PUBLIC_ORIGIN','WEB3AI_LITE_HOME','WEB3AI_PLUGIN','WEB3AI_FOLLOWER_COOKIE','WEB3AI_FOLLOWER_RPC','WEB3AI_FOLLOWER_PEER'];
  return Object.fromEntries(allow.filter(k => env[k] !== undefined).map(k => [k,env[k]]));
}

// A coturn REST credential is short-lived. No static TURN passwords in API responses.
function seedIce(env) {
  const url = env.WEB3AI_TURN_URL;
  const secret = env.WEB3AI_TURN_SECRET;
  check(!env.ICE_SERVERS || env.ICE_SERVERS === '[]', '部署版请使用临时 TURN 凭据');
  if (!url && !secret) return () => [];
  const match = /^turns:([a-z0-9.-]+)(?::([1-9]\d{0,4}))?(?:\?transport=tcp)?$/.exec(url);
  check(match && isSite('https://'+match[1]) && Number(match[2] ?? 5349) <= 65535 && secret?.length >= 32,
    '请配置可信 turns: 中继和至少 32 字符的共享密钥');
  return () => {
    const username = Math.floor(Date.now()/1000 + 3600) + ':' + randomBytes(12).toString('hex');
    const credential = createHmac('sha1',secret).update(username).digest('base64');
    return [{urls:url, username, credential}];
  };
}

const actions = new Set(['/api/plugin/connect','/api/plugin/authorize','/api/plugin/logout','/api/sample',
  '/api/community','/api/signals','/api/presence','/api/transfer','/api/chat']);
const reads = new Set(['/api/seed-config','/api/community','/api/ice','/api/chain-status']);
export function seedGuard(site, now = Date.now) {
  const clients = new Map();
  let active = 0, largeBodies = 0;
  const csp = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'none'; " +
    "form-action 'self'; frame-ancestors 'none'; connect-src 'self' " +
    site.modelOrigins.concat(site.publicConfig.dataOrigins ?? []).join(' ');
  return (req,res) => {
    res.setHeader('Content-Security-Policy',csp);
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=(), payment=()');
    res.setHeader('Strict-Transport-Security','max-age=31536000');
    res.setHeader('X-Frame-Options','DENY');
    const h = req.headers;
    if (req.socket.remoteAddress !== '127.0.0.1' || h.host !== site.host ||
        h['x-forwarded-proto'] !== 'https' || !isIP(h['x-real-ip'] || '') ||
        Object.keys(h).some(k => /^(?:x-demo-did|x-forwarded-(?!proto$).*|forwarded|authorization|transfer-encoding|content-encoding|upgrade|expect)$/.test(k)) ||
        Object.values(req.headersDistinct).some(values => values.length !== 1))
      throw new TeamError('请从指定的 HTTPS 站点访问',403);
    const ip = h['x-real-ip'];
    // Remove proxy-only headers before passing the request to the private wallet API.
    delete h['x-real-ip'];
    delete h['x-forwarded-proto'];
    const api = req.url.startsWith('/api/');
    if (req.method !== 'GET' && req.method !== 'POST') throw new TeamError('不支持此操作',405);
    if (req.method === 'GET' && Number(h['content-length'] || 0) !== 0) throw new TeamError('无效的请求',400);
    if (!api) {
      if (req.method !== 'GET' || /^\/demo\/(?!client\.js$|catalog\.js$)/.test(req.url))
        throw new TeamError('没有此资源',404);
      return;
    }
    if (req.method === 'POST' && !req.url.startsWith('/api/extension/') && h['content-type'] !== 'application/json')
      throw new TeamError('只接受 JSON',415);
    if (!req.url.startsWith('/api/extension/') && h['sec-fetch-site'] && h['sec-fetch-site'] !== 'same-origin')
      throw new TeamError('请从当前数据市场发起操作',403);
    if (!req.url.startsWith('/api/extension/') && !(req.method === 'POST' ? actions : reads).has(req.url))
      throw new TeamError('没有此接口',404);
    if (req.method === 'POST') {
      if (!/^[1-9]\d*$/.test(h['content-length'] || '')) throw new TeamError('需要请求长度',411);
      if (+h['content-length'] > (req.url === '/api/community' ? 13*1024*1024 : 256*1024))
        throw new TeamError('请求过大',413);
    }
    // Bounded buckets keep a peer from monopolizing login challenges or queued SDK jobs.
    const time = now();
    for (const [key,b] of clients) {
      if (b.until > time) break;
      clients.delete(key);
    }
    const b = clients.get(ip) || {until:time+60000, requests:0, connects:0};
    const large = +h['content-length'] > 256*1024;
    if (active >= 64 || (large && largeBodies >= 4) || (!clients.has(ip) && clients.size >= 2048) ||
        ++b.requests > 600 || (req.url === '/api/plugin/connect' && ++b.connects > 30)) {
      res.setHeader('Retry-After','5');
      throw new TeamError('请求较多，请稍后核对原操作',429);
    }
    clients.set(ip,b);
    active++;
    if (large) largeBodies++;
    res.once('close', () => { active--; if (large) largeBodies--; });
  };
}

// Apply a separate budget to persistent community writes. Login retries,
// signaling and time-sensitive settlement calls do not consume it.
export function writeBudget(now = Date.now) {
  const writers = new Map();
  return (did, bytes) => {
    const time = now();
    for (const [id,v] of writers) {
      if (v.until > time) break;
      writers.delete(id);
    }
    const v = writers.get(did) || {until:time+60000, count:0, bytes:0};
    if ((!writers.has(did) && writers.size >= 2048) || v.count >= 90 || v.bytes + bytes > 48*1024*1024)
      throw new TeamError('本分钟提交较多，请稍后核对原操作',429);
    v.bytes += bytes;
    v.count++;
    writers.set(did,v);
  };
}

// The internal snapshot remains intact for licensing, ordering and reputation.
// Anonymous requests do not enumerate registered wallets. Confirmed public
// receipts retain the fields used by isConfirmed(), ratings and resale checks.
export function seedSnapshot(state) {
  const {did,chain} = state;
  if (chain?.plugin !== true || chain.team !== true || chain.isolated !== false ||
      !Number.isSafeInteger(chain.height) || chain.height < 2073 ||
      (did !== 'visitor' && (typeof did !== 'string' || !/^[a-f0-9]{64}$/.test(did))) || chain.guest !== (did === 'visitor')) throw new TeamError('团队链状态待核对',503);
  const visible = new Set([did]);
  const publicKeys = new Set(['id','listingId','buyer','seller','amount','status','txId','index','height',
    'network','settlement','blockHash','lockTxId','lockHeight','lockBlockHash','lockIndex',
    'delivered','fingerprint','license','mode','delivery','demandId']);
  for (const l of state.listings) visible.add(l.seller);
  for (const d of state.demands) visible.add(d.buyer);
  for (const item of state.statements) visible.add(item.author);
  for (const item of state.offers) visible.add(item.seller);
  if (chain.guest) {
    state.assets = [];
    state.reviews = [];
    state.pendingRecords = [];
    state.trades = [];
    delete chain.protocolBalance;
    delete chain.walletAccount;
  }
  state.trades = state.trades.flatMap(t => {
    if (t.buyer === did || t.seller === did || t.status === 'confirmed') {
      visible.add(t.seller);
      visible.add(t.buyer);
      if (t.buyer === did || t.seller === did) return [t];
      return [Object.fromEntries(Object.entries(t).filter(([k]) => publicKeys.has(k)))];
    }
    return t.demandId && !['failed','refunded'].includes(t.status)
      ? [{buyer:t.buyer,demandId:t.demandId,status:'pending'}] : [];
  });
  state.identities = state.identities.filter(i => visible.has(i.did));
}
