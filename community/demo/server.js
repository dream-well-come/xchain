import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { models } from '../src/match.js';
import { createDemo } from './adapter.js';
import { createSignals } from './signals.js';
import { MAX_SAMPLE_BYTES } from '../src/sample.js';

const port = Number(process.env.PORT || 4173);
const origin = 'http://127.0.0.1:' + port;
const types = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css',
  svg: 'image/svg+xml', wasm: 'application/wasm', json: 'application/json', onnx: 'application/octet-stream' };
const modelFile = /^\/models\/(?:dist\/[\w.-]+\.(?:js|mjs|wasm)|[\w-][\w.-]*\/(?:config\.json|tokenizer(?:_config)?\.json|onnx\/model_quantized\.onnx))$/;

export function serveDemo(demo = createDemo()) {
  const vectorModels = Object.keys(models).filter(id =>
    existsSync(new URL('../models/' + id + '/onnx/model_quantized.onnx', import.meta.url)) &&
    existsSync(new URL('../models/dist/transformers.min.js', import.meta.url)));
  const testModels = existsSync(new URL('../start-llm.sh', import.meta.url));
  const exchange = createSignals();
  const presence = new Map();
  const iceServers = JSON.parse(process.env.ICE_SERVERS || '[]');
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self' https: http://127.0.0.1:* http://localhost:*; script-src 'self' 'wasm-unsafe-eval'; base-uri 'none'; frame-ancestors 'none'");
    const file = req.url === '/' ? '/index.html' : req.url;
    try {
      if ('http://' + req.headers.host !== origin || (req.headers.origin && req.headers.origin !== origin)) {
        res.writeHead(403).end();
        return;
      }
      if (['/api/community', '/api/sample', '/api/signals', '/api/transfer', '/api/ice', '/api/presence'].includes(file)) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        const service = demo.forRequest ? await demo.forRequest(req.headers) : demo.forUser(req.headers['x-demo-did']);
        if (req.method === 'GET' && file === '/api/ice') return res.end(JSON.stringify(iceServers));
        if (req.method === 'GET' && file === '/api/community') {
          const state = await service.read();
          state.vectorModels = vectorModels;
          state.testModels = testModels;
          for (const l of state.listings) l.online = presence.get(l.id) > Date.now();
          return res.end(JSON.stringify(state));
        }
        if (req.method === 'POST' && req.headers['content-type'] === 'application/json') {
          let body = '';
          const limit = file === '/api/signals' ? 32768 : file === '/api/community' ? 16384 + 6 * MAX_SAMPLE_BYTES : 16384;
          req.setEncoding('utf8');
          for await (const chunk of req) {
            body += chunk;
            if (body.length > limit) throw new Error('请求过大');
          }
          const data = JSON.parse(body);
          if (file === '/api/sample') return res.end(JSON.stringify(await service.readSample(data.listingId)));
          if (file === '/api/community' && body.length > 16384 &&
              (!['list','editListing'].includes(data.type) || JSON.stringify({ ...data, sample: undefined }).length > 16384)) throw new Error('请求过大');
          if (file === '/api/signals' || file === '/api/transfer' || file === '/api/presence') {
            const state = await service.read();
            if (state.did !== data.actor) throw new Error('请核对当前身份');
            if (file === '/api/presence') {
              const ids = new Set(data.ids);
              for (const l of state.listings) if (l.seller === state.did && ids.has(l.id)) presence.set(l.id, Date.now() + 65000);
              return res.end('{}');
            }
            return res.end(JSON.stringify(file === '/api/signals' ? exchange(state, data.tradeId, data.message)
              : await demo.transfer(state.did, data)));
          }
          if (file === '/api/community') return res.end(JSON.stringify(await service.execute(data)));
        }
      }
      if (req.method === 'GET' && (modelFile.test(file) || /^\/(?:index\.html|(?:src|demo)\/[\w-]+\.(?:js|css|svg))$/.test(file))) {
        const content = await readFile(new URL('..' + file, import.meta.url));
        const ext = file.split('.').pop();
        res.setHeader('Content-Type', types[ext] + (ext === 'wasm' || ext === 'onnx' ? '' : '; charset=utf-8'));
        return res.end(content);
      }
      res.writeHead(404).end();
    } catch (error) {
      if (error.code === 'ENOENT') return res.writeHead(404).end();
      res.writeHead(400).end(JSON.stringify({ error: error.message }));
    }
  }).listen(port, '127.0.0.1', () => console.log('DataSovereign 社区 · ' + (demo.label || '本地演示') + ' ' + origin));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) serveDemo();
