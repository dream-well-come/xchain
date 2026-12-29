// Private, sequential IPC to the team wallet. No forwarding of headers, URLs,
// cookies or credentials to Python. A broken stream is never reused.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { suiteRoot } from './suite.mjs';
import { reply } from './team-auth.mjs';

const origin = 'chrome-extension://bpapooifejpapdoniekijamckafeijom';
const prefix = '/api/extension';
const address = 'xctesttwo(?::|%3[Aa])[a-z0-9]{61}';
const account = 'account=' + address, daily = 'daily=[0-9a-f]{64}';
const read = new RegExp('^/v1/(?:status|tx/[0-9a-f]{64}|wallet/' + address +
  '(?:\\?(?:' + account + '(?:&' + daily + ')?|' + daily + '&' + account + '))?)$');
const post = new Set(['/v1/protocol/check', '/v1/preflight', '/v1/broadcast']);
const maxBody = 200128, maxResponse = 8 * 1024 * 1024, maxPending = 12;
const responseMs = 11500, readLimitMs = 60000;
const readTimeout = {status:504, body:{detail:'团队链查询超时，请稍后重新查询，勿重复提交交易。',code:'UNAVAILABLE'}};
const unavailable = {status:503, body:{detail:'钱包服务暂不可用，请核对原交易，勿重复付款。',code:'UNAVAILABLE'}};
const denied = status => ({status,body:{detail:'钱包请求来源、路径或内容不符合要求。'}});
const blocked = /^(?:forwarded|via|x-forwarded(?:-.+)?|x-real-ip|cf-connecting-ip|true-client-ip|x-original-url|x-rewrite-url|x-http-method-override|proxy-.+|authorization|cookie|x-demo-did|transfer-encoding|content-encoding|trailer|expect|upgrade|range|access-control-request-.+)$/;
const utf8 = buf => new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(buf);
const object = data => data && typeof data === 'object' && !Array.isArray(data);

function validate(req, path, host) {
  const h = req.headers;
  // Chrome can omit Origin on a GET. A same-origin web page can set custom
  // headers, but cannot suppress its browser-controlled Fetch Metadata.
  if (req.socket.remoteAddress !== '127.0.0.1' || h.host !== host ||
      h['x-web3ai-wallet'] !== '2.2' ||
      (h.origin !== undefined && h.origin !== origin) ||
      (req.method === 'POST' && h.origin !== origin) ||
      (h.referer !== undefined && !h.referer.startsWith(origin + '/')) ||
      (h['sec-fetch-site'] !== undefined && !['none','cross-site'].includes(h['sec-fetch-site'])) ||
      (h['sec-fetch-mode'] !== undefined && h['sec-fetch-mode'] !== 'cors') ||
      (h['sec-fetch-dest'] !== undefined && h['sec-fetch-dest'] !== 'empty') ||
      Object.keys(h).some(key => blocked.test(key)) ||
      Object.values(req.headersDistinct).some(values => values.length !== 1)) return 403;
  if (!req.url.startsWith(prefix + '/') || path.length > 384) return 404;
  const length = h['content-length'];
  if (req.method === 'GET') {
    if (!read.test(path)) return 404;
    return length === undefined || length === '0' ? 0 : 400;
  }
  if (req.method !== 'POST') return 405;
  if (!post.has(path)) return 404;
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(h['content-type'] || '')) return 415;
  if (!/^[1-9]\d*$/.test(length || '')) return 400;
  return Number(length) > maxBody ? 413 : 0;
}

function send(res, response) {
  if (res.destroyed || res.writableEnded) return;
  if (response.retryAfter) res.setHeader('Retry-After',response.retryAfter);
  reply(res,response.status,response.body);
}

export function startWalletBridge({env = process.env, launch = spawn, site = null} = {}) {
  if (env.WEB3AI_PLUGIN !== 'team' || (!site && env.PORT !== '4178') || env.WEB3AI_TEAM === '1' ||
      (env.WALLET_ISOLATED ?? '0') !== '0') return null;
  // Keep the original environment on recovery. Never pick up another
  // market's transport or index from subsequent process.env mutations.
  const config = {...env};
  const script = join(suiteRoot(config),'scripts/team/lite_bridge.py');
  const pending = new Set(), queue = [];
  let child, ready = false, closed = false, active, retryAt = 0, progress;

  function finish(job, response) {
    if (!pending.delete(job)) return;
    clearTimeout(job.timer);
    clearTimeout(job.watchdog);
    const i = queue.indexOf(job);
    if (i !== -1) queue.splice(i,1);
    if (job.reading) {
      job.res.setHeader('Connection','close');
      job.req.resume();
    }
    if (response && !job.expired) send(job.res,response);
  }

  function dispatch() {
    while (ready && !active && queue.length) {
      const job = queue.shift();
      if (job.req.aborted || job.res.destroyed || job.res.writableEnded) {
        finish(job);
        continue;
      }
      if (performance.now() >= job.deadline) {
        finish(job,job.readOnly ? readTimeout : unavailable);
        continue;
      }
      active = job;
      try {
        if (!child.stdin.writable) throw Error();
        child.stdin.write(JSON.stringify(job.message) + '\n');
      } catch { retire(); }
    }
  }

  function retire() {
    const worker = child;
    child = active = undefined;
    ready = false;
    progress = undefined;
    retryAt = performance.now() + 15000;
    for (const job of pending) finish(job,unavailable);
    if (!worker) return;
    clearTimeout(worker.warmup);
    worker.stdin.destroy();
    worker.stdout.destroy();
    if (worker.exitCode == null && worker.signalCode == null) {
      worker.kill('SIGTERM');
      const force = setTimeout(() => {
        if (worker.exitCode == null && worker.signalCode == null) worker.kill('SIGKILL');
      },2000).unref();
      worker.once('exit', () => clearTimeout(force));
    }
  }

  function start() {
    if (closed || child || performance.now() < retryAt) return;
    try {
      child = launch(config.XCHAIN_PYTHON || 'python3',['-IBu',script,'--progress'],
        {env:config,stdio:['pipe','pipe','ignore']});
    } catch { retire(); return; }
    const worker = child;
    const fail = () => { if (child === worker) retire(); };
    worker.on('error',fail);
    worker.once('exit',fail);
    worker.stdin.on('error',fail);
    worker.stdout.on('error',fail);
    worker.stdout.once('close',fail);
    worker.stdout.once('end',fail);
    worker.warmup = setTimeout(fail,900000).unref();
    // Only before ready can multiple index checkpoints arrive together.
    // No command is queued or dispatched during this handshake.
    let startup = Buffer.alloc(0);
    function handshake(chunk) {
      startup = Buffer.concat([startup,chunk]);
      let end;
      while ((end = startup.indexOf(10)) >= 0) {
        if (end > 128) return fail();
        const row = JSON.parse(utf8(startup.subarray(0,end)));
        startup = startup.subarray(end+1);
        if (row?.ready === true && Object.keys(row).length === 1) {
          if (startup.length) return fail();
          clearTimeout(worker.warmup);
          ready = true;
          progress = undefined;
          return;
        }
        if (!object(row) || Object.keys(row).length !== 2 || !Number.isSafeInteger(row.height) ||
            !Number.isSafeInteger(row.target) || row.target < 2073 || row.height < 0 || row.height > row.target)
          return fail();
        const {height,target} = row;
        progress = {phase:height === target ? 'checking' : 'indexing',height,target};
      }
      if (startup.length > 128) fail();
    }
    let chunks = [], size = 0;
    worker.stdout.on('data',chunk => {
      if (child !== worker) return;
      try {
        if (!ready) return handshake(chunk);
        size += chunk.length;
        if (size > maxResponse) return fail();
        chunks.push(chunk);
        const end = chunk.indexOf(10);
        if (end < 0) return;
        // At most one response per dispatch. Extra lines lose correlation.
        if (end !== chunk.length-1) return fail();
        const row = JSON.parse(utf8(Buffer.concat(chunks,size)));
        chunks = [];
        size = 0;
        if (!active || !object(row?.body) || !Number.isInteger(row.status) ||
            !(row.status === 200 || (row.status >= 400 && row.status <= 599)) ||
            Object.keys(row).some(key => !['status','body','retryAfter'].includes(key)) ||
            (row.retryAfter !== undefined && (typeof row.retryAfter !== 'string' ||
              !/^\d{1,6}$/.test(row.retryAfter)))) return fail();
        // stdout can run before a due timer when the event loop was busy.
        finish(active,active.readOnly && performance.now() >= active.deadline ? readTimeout : row);
        active = undefined;
        dispatch();
      } catch { fail(); }
    });
  }

  function handle(req,res) {
    const method = req.method, path = req.url.slice(prefix.length);
    const status = validate(req,path,site?.host ?? '127.0.0.1:4178');
    if (status) return send(res,denied(status));
    if (!ready) {
      // Only a fresh read may start a replacement worker, never a queued write.
      if (method === 'GET') {
        start();
        if (child) return send(res,{status:503,retryAfter:'3',
          body:{detail:'钱包服务正在同步团队链，请稍后重新查询。',code:'UNAVAILABLE'}});
      }
      return send(res,unavailable);
    }
    if (pending.size >= maxPending) return send(res,{...denied(429),retryAfter:'1'});
    const readOnly = method === 'GET' || path === '/v1/protocol/check';
    const job = {req,res,readOnly,deadline:performance.now()+responseMs,message:{method,path,body:null}};
    pending.add(job);
    // A disconnected client cannot authorize a queued transaction. For an
    // in-flight one, consume the original result or retire the entire stream.
    const cancel = () => { if (job !== active) finish(job); };
    req.once('aborted',cancel);
    req.once('error',cancel);
    res.once('close',cancel);
    job.timer = setTimeout(() => {
      if (job.reading) return finish(job,denied(408));
      if (active !== job) return finish(job,readOnly ? readTimeout : unavailable);
      if (!readOnly) return retire();
      // Keep this slot and the SSH session until the worker's one reply is
      // consumed and discarded. No other request may claim that response.
      job.expired = true;
      send(res,readTimeout);
    },responseMs).unref();
    if (readOnly) job.watchdog = setTimeout(() => {
      if (active === job) retire();
    },readLimitMs).unref();
    function enqueue() {
      queue.push(job);
      dispatch();
    }
    if (method === 'GET') return enqueue();
    job.reading = true;
    const chunks = [];
    let size = 0;
    req.on('data',chunk => {
      if (!pending.has(job)) return;
      size += chunk.length;
      if (size > maxBody) return finish(job,denied(413));
      chunks.push(chunk);
    });
    req.once('end', () => {
      if (!pending.has(job)) return;
      job.reading = false;
      try {
        if (size !== Number(req.headers['content-length'])) throw Error();
        const raw = utf8(Buffer.concat(chunks,size));
        if (!object(JSON.parse(raw))) throw Error();
        job.message.body = raw; // Python must see duplicate fields and exact bytes.
      } catch { return finish(job,denied(400)); }
      enqueue();
    });
  }
  start();
  function status() {
    start();
    if (!child) return {phase:'unavailable'};
    if (ready) return {phase:'ready'};
    return progress ?? {phase:'starting'};
  }
  return {handle,status,close() { closed = true; retire(); }};
}
