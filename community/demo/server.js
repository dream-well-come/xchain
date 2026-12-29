import { serveProof } from './proof-assets.js';
import { createServer } from 'node:http';
import { seedGuard, seedSnapshot, writeBudget } from '../rc2/seed.mjs';
import { suiteRoot } from '../rc2/suite.mjs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { TeamError, reply, teamSummary, walletAction, teamHealth } from '../rc2/team-auth.mjs';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { walletBuilds } from '../src/wallet-release.js';
import { models } from '../src/match.js';
import { createDemo } from './adapter.js';
import { createSignals } from './signals.js';
import { chatBody, createChat } from './chat.js';
import { createPairing } from './automatic.js';
import { MAX_SAMPLE_BYTES } from '../src/sample.js';

const port = Number(process.env.PORT || 4173);
const types = { dat: 'application/octet-stream', html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css',
  svg: 'image/svg+xml', wasm: 'application/wasm', json: 'application/json', onnx: 'application/octet-stream' };
const modelFile = /^\/models\/(?:dist\/[\w.-]+\.(?:js|mjs|wasm)|[\w-][\w.-]*\/(?:config\.json|tokenizer(?:_config)?\.json|onnx\/model_quantized\.onnx))$/;

export function serveDemo(demo = createDemo()) {
  const { team, plugin, site } = demo;
  if (process.env.WEB3AI_PUBLIC_ORIGIN !== undefined && !site ||
      site && (team || plugin?.mode !== 'team' || !demo.extension))
    throw Error('部署模式禁止使用演示、隔离链或旧钱包服务');
  const origin = site?.origin ?? 'http://127.0.0.1:' + port;
  const ingress = site && seedGuard(site);
  const budget = site && writeBudget();
  const guard = team || plugin;
  const bridge = !site && port === 4178 && plugin?.mode === 'team' && demo.extension;
  // A user may move the generated ZIP when installing it. Keep a verified
  // copy for this server generation, never serve a mismatched build.
  const build = site?.wallet ?? (plugin && walletBuilds[plugin.mode]);
  async function verifiedPlugin() {
    const data = await readFile(join(suiteRoot(), 'wallet', build.file));
    if (createHash('sha256').update(data).digest('hex') !== build.sha256)
      throw Error('插件校验失败，请重新构建并重启市场');
    return data;
  }
  const archived = site?.archive ?? (build && verifiedPlugin().catch(() => null));
  const vectorModels = Object.keys(models).filter(id =>
    existsSync(new URL('../models/' + id + '/onnx/model_quantized.onnx', import.meta.url)) &&
    existsSync(new URL('../models/dist/transformers.min.js', import.meta.url)));
  const testModels = existsSync(new URL('../start-llm.sh', import.meta.url));
  const exchange = createSignals();
  const pair = createPairing();
  const presence = new Map();
  const iceServers = JSON.parse(process.env.ICE_SERVERS || '[]');
  const chat = createChat({ice:() => site ? site.ice() : iceServers, relayOnly:site?.publicConfig.relayOnly});
  plugin?.onRevoke?.(chat.revoke);
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self' https: http://127.0.0.1:* http://localhost:*; script-src 'self' 'wasm-unsafe-eval'; base-uri 'none'; frame-ancestors 'none'");
    if (ingress) {
      try { ingress(req,res); }
      catch (e) {
        res.setHeader('Connection','close');
        return reply(res,e instanceof TeamError ? e.code : 400,{error:e instanceof TeamError ? e.message : '无效的请求'});
      }
    }
    // Extension requests carry no community cookie or DID. Keep this route
    // separate from both the web origin guard and the legacy wallet.
    if (req.url.startsWith('/api/extension/')) {
      if ((!site && port !== 4178) || plugin?.mode !== 'team' || !demo.extension) return res.writeHead(404).end();
      return demo.extension.handle(req,res);
    }
    if (guard) {
      res.setHeader('Referrer-Policy','no-referrer');
      res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    }
    const file = req.url === '/' ? '/index.html' : req.url;
    try {
      if (req.headers.host !== (site?.host ?? '127.0.0.1:'+port) ||
          (req.headers.origin !== undefined && req.headers.origin !== origin)) {
        res.writeHead(403).end();
        return;
      }
      if (site && file === '/api/seed-config')
        return reply(res,200,{...site.publicConfig, walletSync:demo.extension.status()});
      if (plugin && file.startsWith('/api/') && await plugin.guard(req,res,file)) return;
      if (bridge && file === '/api/wallet-sync') {
        if (req.method !== 'GET') return res.writeHead(405, {Allow:'GET'}).end();
        return reply(res,200,bridge.status());
      }
      if (!plugin && !team && file === '/wallet.html') return res.writeHead(302,{Location:'/'}).end();
      if (plugin && ['/wallet.html','/login.html'].includes(file)) return res.writeHead(302,{Location:'/#wallet'}).end();
      if (team && file.startsWith('/api/')) {
        if (file === '/api/team-health') return await teamHealth(req,res,demo);
        if (await team.guard(req,res,file)) return;
        if (file.startsWith('/api/wallet/')) return await walletAction(req,res,file,demo);
      }
      if (file === '/api/chat') {
        const h = req.headers;
        const bound = guard?.requireDid(h);
        const data = await chatBody(req,origin);
        let state;
        const snapshot = async () => {
          const service = demo.forRequest ? await demo.forRequest(h,{withBalance:false}) : demo.forUser(h['x-demo-did']);
          const current = await service.read();
          guard?.checkQueued(h,bound);
          return current;
        };
        if (guard) guard.checkQueued(h,bound);
        else state = await snapshot();
        const session = guard?.chatSession(h);
        return reply(res,200,await chat.exchange(bound ?? state.did,data,session,() => state ?? snapshot()));
      }
      if (file === '/api/wallet') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET' }).end();
        if (!demo.forRequest) return res.end(JSON.stringify({ mode: 'demo' }));
        try {
          const service = await demo.forRequest(req.headers, { strictIdentity: true });
          const wallet = await service.wallet();
          if (team) return reply(res,200,teamSummary(wallet,service.did));
          const { mode, height, did, address, available, reserved } = wallet;
          if (mode === 'xctest2') return res.end(JSON.stringify({ mode }));
          if (mode !== 'isolated' || !Number.isSafeInteger(height) || height < 0 ||
              !/^[0-9a-f]{64}$/.test(did) || !/^xctesttwo:[a-z0-9]{61}$/.test(address) ||
              ![available, reserved].every(n => typeof n === 'string' && /^(0|[1-9][0-9]*)$/.test(n))) {
            throw new Error();
          }
          return res.end(JSON.stringify({ mode, height, did, address, available, reserved }));
        } catch {
          return res.writeHead(503).end('{"error":"钱包状态暂不可用，请核对身份后刷新"}');
        }
      }
      if (file === '/api/chain-status') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET' }).end();
        try {
          const service = demo.forRequest ? await demo.forRequest(req.headers) : demo.forUser(req.headers['x-demo-did']);
          const { mode, height } = await service.chainStatus();
          if (site && (mode !== 'xctest2' || height < 2073)) throw Error();
          if (mode === 'demo' ? height !== null : !['isolated', 'xctest2'].includes(mode) ||
              !Number.isSafeInteger(height) || height < 0) throw new Error();
          return res.end(JSON.stringify({ mode, height }));
        } catch {
          return res.writeHead(503).end('{"error":"节点状态暂不可用"}');
        }
      }
      if (['/api/community', '/api/sample', '/api/signals', '/api/transfer', '/api/ice', '/api/presence'].includes(file)) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        // Signal and transfer routes need a fresh order, not a second wallet index scan.
        const options = {withBalance: !['/api/signals','/api/transfer','/api/presence','/api/ice'].includes(file)};
        const getService = () => demo.forRequest ? demo.forRequest(req.headers,options) : demo.forUser(req.headers['x-demo-did']);
        if (req.method === 'GET' && file === '/api/ice') {
          if (site?.publicConfig.relayOnly) {
            const service = await getService();
            const state = await service.read();
            guard.checkQueued(req.headers,service.did);
            if (!state.trades.some(t => t.status === 'ordered' && !t.delivered &&
                (t.buyer === service.did || t.seller === service.did))) throw new TeamError('当前没有待交付订单',403);
          }
          return res.end(JSON.stringify(site ? site.ice() : iceServers));
        }
        if (req.method === 'GET' && file === '/api/community') {
          const service = await getService();
          const state = await service.read();
          if (site) {
            guard.checkQueued(req.headers,service.did);
            seedSnapshot(state);
          }
          if (state.did !== 'visitor' && !state.chain?.guest && (!state.chain || state.chain.identityStatus === 'active')) {
            guard?.requireDid(req.headers,state.did);
            state.chatInvites = chat.invites(state.did);
          }
          state.automaticTransfer = true;
          if (bridge) state.chain.walletSync = true;
          state.vectorModels = vectorModels;
          state.testModels = !site && testModels;
          for (const l of state.listings) l.online = presence.get(l.id) > Date.now();
          return res.end(JSON.stringify(state));
        }
        if (req.method === 'POST' && req.headers['content-type'] === 'application/json') {
          const bound = guard?.requireDid(req.headers);
          if (site && file === '/api/community') budget(bound, Number(req.headers['content-length']));
          let body = '';
          const limit = file === '/api/transfer' ? 80000 : file === '/api/signals' ? 32768 : file === '/api/community' ? 16384 + 6 * MAX_SAMPLE_BYTES : 16384;
          const canApprove = plugin && ['/api/transfer','/api/community'].includes(file);
          req.setEncoding('utf8');
          for await (const chunk of req) {
            body += chunk;
            if (body.length > limit + (canApprove ? 210000 : 0)) throw new Error('请求过大');
          }
          let data;
          try { data = JSON.parse(body); }
          catch { throw new Error('无效的 JSON 请求'); }
          if (guard) {
            guard.requireDid(req.headers,bound);
            if (!data || Array.isArray(data) || typeof data !== 'object' ||
                ((file !== '/api/sample' || Object.hasOwn(data,'actor')) && data.actor !== bound)) {
              throw new TeamError('请核对当前授权身份',403);
            }
          }
          if (canApprove && data._approval !== undefined) {
            if (JSON.stringify(data._approval).length > 210000) throw Error('授权过大');
            body = JSON.stringify({...data,_approval:undefined});
          }
          if (body.length > limit) throw Error('请求过大');
          if (file === '/api/transfer' && body.length > 16384 &&
              !(data?.action === 'seal' && typeof data.cloud?.cipher === 'string' && data.cloud.cipher.length <= 76000 &&
                JSON.stringify({...data,cloud:{...data.cloud,cipher:''},_approval:undefined}).length <= 2048) && (!team || data?.action !== 'extensionFund'
              || typeof data.raw !== 'string' || data.raw.length > 32000 || JSON.stringify({...data, raw:''}).length>2048))
            throw new Error('备款请求过大');

          if (file === '/api/community' && body.length > 16384 &&
              (!['list','editListing'].includes(data.type) || JSON.stringify({ ...data, sample: undefined, ...(canApprove ? {_approval:undefined} : {}) }).length > 16384)) throw new Error('请求过大');
          const service = await getService();
          if (guard) guard.requireDid(req.headers,service.did);
          if (file === '/api/sample') return res.end(JSON.stringify(await service.readSample(data.listingId)));
          if (file === '/api/signals' || file === '/api/transfer' || file === '/api/presence') {
            const state = await service.read();
            if (guard) guard.checkQueued(req.headers,service.did);
            if (state.did !== data.actor) throw new Error('请核对当前身份');
            if (file === '/api/presence') {
              if (data.ready !== undefined) return res.end(JSON.stringify(pair(state, data.ready)));
              if (!Array.isArray(data.ids)) throw new TeamError('在线挂单列表无效',400);
              for (const [id,until] of presence) if (until <= Date.now()) presence.delete(id);
              const ids = new Set(data.ids);
              for (const l of state.listings) if (l.seller === state.did && ids.has(l.id)) presence.set(l.id, Date.now() + 65000);
              return res.end('{}');
            }
            return res.end(JSON.stringify(file === '/api/signals' ? exchange(state, data.tradeId, data.message)
              : await demo.transfer(state.did, data, req.headers)));
          }
          if (file === '/api/community') return res.end(JSON.stringify(await service.execute(data)));
        }
      }
      if (file === '/wallet-extension.zip') {
        if (!plugin && !team) return res.writeHead(404).end();
        if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET' }).end();
        const zip = plugin ? build.file : 'Web3AI-xChain-Chrome-1.2.0.zip';
        const archive = build ? (await archived || await verifiedPlugin())
          : await readFile(join(suiteRoot(), 'wallet', zip));
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', 'attachment; filename="'+zip+'"');
        return res.end(archive);
      }
      if (file === '/wallet.html' || file === '/login.html') {
        res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'");
        res.setHeader('Referrer-Policy', 'no-referrer');
      }
      if (req.method === 'GET' && file.startsWith('/proof/')) return await serveProof(file.slice(7),req,res,types);
      if (req.method === 'GET' && ((team && file === '/login.html') || modelFile.test(file) || /^\/(?:(?:index|chain|wallet)\.html|(?:src|demo)\/[\w-]+\.(?:js|css|svg))$/.test(file))) {
        const content = await readFile(new URL('..' + file, import.meta.url));
        const ext = file.split('.').pop();
        res.setHeader('Content-Type', types[ext] + (ext === 'dat' || ext === 'wasm' || ext === 'onnx' ? '' : '; charset=utf-8'));
        return res.end(content);
      }
      res.writeHead(404).end();
    } catch (error) {
      if (plugin && error.prompt) return reply(res,428,{prompt:error.prompt});
      if (error instanceof TeamError) return reply(res,error.code,{error:error.message});
      if (error.code === 'ENOENT') return res.writeHead(404).end();
      if (site && (error.code || !(error instanceof Error) || error.name !== 'Error' ||
          error.message.length > 300 || /[\\/]|\b(?:cookie|authorization|password)\b/i.test(error.message)))
        return reply(res,400,{error:'请求未完成，请核对输入和原操作状态'});
      res.writeHead(400).end(JSON.stringify({ error: error.message }));
    }
  });
  if (site) {
    server.requestTimeout = 30000;
    server.headersTimeout = 10000;
    server.maxConnections = 256;
  }
  return server.listen(port, '127.0.0.1', () => console.log('DataSovereign 社区 · ' + (demo.label || '本地演示') + ' ' + origin));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) serveDemo();
