import { randomBytes } from 'node:crypto';
import { TeamError, reply, chatBinding } from './team-auth.mjs';
import { addressType } from '../src/wallet-team.js';

const visitor = 'visitor';
function deny(message, code = 403) { throw new TeamError(message, code); }
async function body(req) {
  if (req.headers['content-type'] !== 'application/json') deny('只接受 JSON',415);
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    if ((size += c.length) > 16384) deny('授权响应过大',413);
    chunks.push(c);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks)); } catch {}
  if (!data || typeof data !== 'object' || Array.isArray(data)) deny('钱包响应无效',400);
  return data;
}

export function pluginAuth(call, port, mode = 'isolated', site = null) {
  if (site ? mode !== 'team' : !(mode === 'isolated' && port === 4179 || mode === 'team' && port === 4178))
    throw Error('请在当前钱包允许的来源启动');
  const origin = site?.origin ?? 'http://127.0.0.1:' + port;
  // HTTP cookies are not port-scoped. A logout in one network must not
  // clobber the other network's session or its pending login challenge.
  const name = site ? '__Host-web3ai_seed' : 'web3ai_plugin_' + mode;
  const scope = site ? 'Path=/; Secure' : 'Path=/api';
  function token(headers) {
    const parts = (headers.cookie || '').split(';').map(v => v.trim()).filter(v => v.startsWith(name+'='));
    return parts.length === 1 ? parts[0].slice(name.length+1) : '';
  }
  const sessions = new Map();
  function session(headers) {
    const key = token(headers);
    const value = sessions.get(key);
    if (value && value.until > Date.now()) return value;
    sessions.delete(key);
  }
  function requireDid(headers, expected) {
    const did = session(headers)?.did || visitor;
    if (expected !== undefined && did !== expected) deny('钱包身份已变更，请刷新',401);
    return did;
  }
  let onRevoke;
  function revoke(did) {
    for (const [key,v] of sessions) if (v.did === did) sessions.delete(key);
    onRevoke?.(did);
  }
  function rotate(req, res, item, seconds) {
    sessions.delete(token(req.headers));
    for (const [key,v] of sessions) if (v.until <= Date.now()) sessions.delete(key);
    if (item && sessions.size >= 256) deny('授权过多，请稍后再试',429);
    const key = item ? randomBytes(32).toString('hex') : '';
    if (item) sessions.set(key, { ...item, until:Date.now() + seconds*1000 });
    res.setHeader('Set-Cookie', name+'='+key+'; '+scope+'; Max-Age='+seconds+'; SameSite=Strict; HttpOnly');
  }
  return {
    mode, requireDid, checkQueued:requireDid, close:() => sessions.clear(),
    chatSession: headers => chatBinding(sessions,token(headers)),
    revoke, onRevoke(handler) { onRevoke = handler; },
    // Attach a wallet capability to a single signed session. Another login
    // with the same DID cannot change how this session funds an order.
    walletAccount(headers) {
      const user = session(headers);
      return user?.did && user.did === user.funding?.did ? user.funding.address : undefined;
    },
    async guard(req,res,path) {
      const h = req.headers;
      if (h.host !== (site?.host ?? '127.0.0.1:'+port) || h['x-demo-did'] !== undefined ||
          (h.origin !== undefined && h.origin !== origin) ||
          (h['sec-fetch-site'] && h['sec-fetch-site'] !== 'same-origin') ||
          (req.method !== 'GET' && h.origin !== origin)) deny('请从当前数据市场发起操作');
      if (path.startsWith('/api/plugin/')) {
        if (req.method !== 'POST') deny('仅接受 POST',405);
        const data = await body(req);
        const action = path.slice('/api/plugin/'.length);
        if (action === 'logout') {
          rotate(req,res,null,0);
          reply(res,200,{ok:true});
          return true;
        }
        // Address is checked against the full public account and signed into the
        // Python session challenge. Never use fields supplied with an approval.
        let funding, binding = data.snapshot?.address, challengeDid = data.snapshot?.did;
        if (action === 'authorize') {
          const pending = session(h);
          if (!data.id || pending?.pending !== data.id) deny('授权请求已失效，请重新连接');
          ({funding, binding, challengeDid} = pending);
          sessions.delete(token(h));
        } else if (action !== 'connect' || requireDid(h) !== visitor) deny('请先断开当前连接');
        else if (data.snapshot && Object.hasOwn(data.snapshot,'walletOrderFunding')) {
          const s = data.snapshot;
          if (mode !== 'team' || s.walletOrderFunding !== true || s.status !== 'active' ||
              s.network !== 'xctest2' || s.walletFunding !== true || Object.hasOwn(s,'registrationTxId') ||
              typeof s.did !== 'string' || !/^[a-f0-9]{64}$/.test(s.did) || addressType(s.address) !== 'P2SH32')
            deny('请使用当前团队钱包重新连接');
          funding = {did:s.did,address:s.address};
        }
        const result = await call({ op:'plugin', action, data }, () => {
          if (req.aborted || res.destroyed) deny('请求已取消');
        });
        if (funding && (action === 'connect' ?
          result.prompt?.action !== 'signMessage' || result.prompt.params?.purpose !== 'session' :
          result.did !== funding.did || result.prompt || result.pending || result.registrationRequired))
          deny('钱包授权身份不一致，请重新连接');
        if (Object.hasOwn(result,'registrationRequired')) {
          if (mode !== 'team' || action !== 'authorize' || result.registrationRequired !== true ||
              result.amount !== 150000 || addressType(result.address) !== 'P2PQH' ||
              Object.keys(result).length !== 3) deny('登记准备信息不符，请重新连接');
          rotate(req,res,null,0);
        } else if (Object.hasOwn(result,'pending')) {
          if (mode !== 'team' || action !== 'authorize' || result.pending !== true ||
              typeof result.txId !== 'string' || !/^[a-f0-9]{64}$/.test(result.txId) ||
              Object.keys(result).length !== 2) deny('登记回执不符，请核对原交易');
          rotate(req,res,null,0);
        } else if (result.prompt?.id) rotate(req,res,{pending:result.prompt.id,funding,binding,challengeDid},180);
        else if (action === 'authorize' && typeof result.did === 'string' && /^[a-f0-9]{64}$/.test(result.did)) {
          if (challengeDid && result.did !== challengeDid) deny('请重新核对登录身份');
          if ([...sessions.values()].some(v => v.did === result.did && v.binding !== binding)) revoke(result.did);
          rotate(req,res,{did:result.did,funding,binding},3600);
        } else deny('未能确认插件身份');
        reply(res,200,result);
        return true;
      }
      if (!site && mode === 'team' && req.method === 'GET' && path === '/api/wallet-sync') return false;
      if (requireDid(h) === visitor && !(req.method === 'GET' && ['/api/community','/api/chain-status'].includes(path))
          && !(req.method === 'POST' && path === '/api/sample')) deny('请先连接钱包并授权 DID',401);
      return false;
    }
  };
}
