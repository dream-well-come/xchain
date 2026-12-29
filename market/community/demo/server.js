import { serveProof } from './proof-assets.js';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { TeamError, reply, teamSummary, walletAction, teamHealth } from '../rc2/team-auth.mjs';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { walletBuilds } from '../src/wallet-release.js';
import { models } from '../src/match.js';
import { createDemo } from './adapter.js';
import { chatBody, createChat } from './chat.js';
import { createPairing } from './automatic.js';
import { createSignals } from './signals.js';
import { MAX_SAMPLE_BYTES } from '../src/sample.js';

const port = Number(process.env.PORT || 4173);
const origin = 'http://127.0.0.1:' + port;
const types = { dat: 'application/octet-stream', html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css',
  svg: 'image/svg+xml', wasm: 'application/wasm', json: 'application/json', onnx: 'application/octet-stream' };
const modelFile = /^\/models\/(?:dist\/[\w.-]+\.(?:js|mjs|wasm)|[\w-][\w.-]*\/(?:config\.json|tokenizer(?:_config)?\.json|onnx\/model_quantized\.onnx))$/;

export function serveDemo(demo = createDemo()) {
  const { team, plugin } = demo;
  const guard = team || plugin;
  const bridge = port === 4178 && plugin?.mode === 'team' && demo.extension;
  // A user may move the generated ZIP when installing it. Keep a verified
  // copy for this server generation, never serve a mismatched build.
  const build = plugin && walletBuilds[plugin.mode];
  async function verifiedPlugin() {
    const data = await readFile(new URL('../../../wallet/'+build.file, import.meta.url));
    if (createHash('sha256').update(data).digest('hex') !== build.sha256)
      throw Error('插件校验失败，请重新构建并重启市场');
    return data;
  }
  const archived = build && verifiedPlugin().catch(() => null);
  const vectorModels = Object.keys(models).filter(id =>
    existsSync(new URL('../models/' + id + '/onnx/model_quantized.onnx', import.meta.url)) &&
    existsSync(new URL('../models/dist/transformers.min.js', import.meta.url)));
  const testModels = existsSync(new URL('../start-llm.sh', import.meta.url));
  const exchange = createSignals();
  const pair = createPairing();
  const presence = new Map();
  const iceServers = JSON.parse(process.env.ICE_SERVERS || '[]');
  const chat = createChat({ice:() => iceServers});
  plugin?.onRevoke?.(chat.revoke);
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self' https: http://127.0.0.1:* http://localhost:*; script-src 'self' 'wasm-unsafe-eval'; base-uri 'none'; frame-ancestors 'none'");
    // Extension requests carry no community cookie or DID. Keep this route
    // separate from both the web origin guard and the legacy wallet.
    if (req.url.startsWith('/api/extension/')) {
      if (!bridge) return res.writeHead(404).end();
      return bridge.handle(req,res);
    }
    if (guard) {
      res.setHeader('Referrer-Policy','no-referrer');
      res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    }
    const file = req.url === '/' ? '/index.html' : req.url;
    try {
      if ('http://' + req.headers.host !== origin || (req.headers.origin && req.headers.origin !== origin)) {
        res.writeHead(403).end();
        return;
      }
      if (plugin && file.startsWith('/api/') && await plugin.guard(req,res,file)) return;
      if (bridge && file === '/api/wallet-sync') {
        if (req.method !== 'GET') return res.writeHead(405,{Allow:'GET'}).end();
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
        const options = {withBalance: !['/api/signals','/api/transfer','/api/presence'].includes(file)};
        const service = demo.forRequest ? await demo.forRequest(req.headers,options) : demo.forUser(req.headers['x-demo-did']);
        if (req.method === 'GET' && file === '/api/ice') return res.end(JSON.stringify(iceServers));
        if (req.method === 'GET' && file === '/api/community') {
          const state = await service.read();
          if (bridge) state.chain.walletSync = true;
          if (state.did !== 'visitor' && !state.chain?.guest && (!state.chain || state.chain.identityStatus === 'active')) {
            guard?.requireDid(req.headers,state.did);
            state.chatInvites = chat.invites(state.did);
          }
          state.automaticTransfer = true;
          state.vectorModels = vectorModels;
          state.testModels = testModels;
          for (const l of state.listings) l.online = presence.get(l.id) > Date.now();
          return res.end(JSON.stringify(state));
        }
        if (req.method === 'POST' && req.headers['content-type'] === 'application/json') {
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
            guard.requireDid(req.headers,service.did);
            if (!data || Array.isArray(data) || typeof data !== 'object' ||
                ((file !== '/api/sample' || Object.hasOwn(data,'actor')) && data.actor !== service.did)) {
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
          if (file === '/api/sample') return res.end(JSON.stringify(await service.readSample(data.listingId)));
          if (file === '/api/community' && body.length > 16384 &&
              (!['list','editListing'].includes(data.type) || JSON.stringify({ ...data, sample: undefined, ...(canApprove ? {_approval:undefined} : {}) }).length > 16384)) throw new Error('请求过大');
          if (file === '/api/signals' || file === '/api/transfer' || file === '/api/presence') {
            const state = await service.read();
            if (guard) guard.checkQueued(req.headers,service.did);
            if (state.did !== data.actor) throw new Error('请核对当前身份');
            if (file === '/api/presence') {
              if (data.ready !== undefined) return res.end(JSON.stringify(pair(state, data.ready)));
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
        if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET' }).end();
        const zip = plugin ? walletBuilds[plugin.mode].file : 'Web3AI-xChain-Chrome-1.2.0.zip';
        const archive = build ? (await archived || await verifiedPlugin())
          : await readFile(new URL('../../../wallet/'+zip, import.meta.url));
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
      res.writeHead(400).end(JSON.stringify({ error: error.message }));
    }
  }).listen(port, '127.0.0.1', () => console.log('DataSovereign 社区 · ' + (demo.label || '本地演示') + ' ' + origin));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) serveDemo();
