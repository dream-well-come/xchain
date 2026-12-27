import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync } from 'node:fs';
import { connect } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { runtimeConfig } from './scripts/runtime-config.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const runtime = resolve(root, '.runtime');
let config;
try {
  config = runtimeConfig(root, process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
const [major, minor, patch] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && (minor < 13 || (minor === 13 && patch < 1)))) {
  console.error('需要 Node.js 22.13.1 或更新版本。');
  process.exit(2);
}
const { demo, node: executable, python, libcrypto } = config;
const marketPort = demo ? '4173' : '4179';
const market = 'http://127.0.0.1:' + marketPort;
const toolPort = demo ? '4789' : '4788';
const mindpack = 'http://127.0.0.1:' + toolPort;
const mindpackEntry = resolve(root, 'mindpack/dist/cli.js');
const children = [];
const quitting = new AbortController();

function stop(exitCode) {
  if (quitting.signal.aborted) return;
  process.exitCode = exitCode;
  quitting.abort();
  for (const child of children) child.kill('SIGTERM');
  const timer = setTimeout(() => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }, 8000);
  timer.unref();
}

function launch(label, cwd, args, env) {
  const child = spawn(process.execPath, args, { cwd, stdio: 'inherit', env: { ...process.env, ...env } });
  children.push(child);
  child.once('error', error => {
    console.error(label + '启动失败', error.message);
    stop(1);
  });
  child.once('exit', (code, signal) => {
    if (quitting.signal.aborted) return;
    console.error(label + '意外退出', code ?? signal);
    stop(code || 1);
  });
}

async function ready(url, expectedMode) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    quitting.signal.throwIfAborted();
    try {
      const response = await fetch(url, { signal: AbortSignal.any([quitting.signal, AbortSignal.timeout(1500)]) });
      if (response.ok) {
        if (!expectedMode) {
          await response.body?.cancel();
          return;
        }
        const data = await response.json();
        if (data.mode === expectedMode) return;
      }
    } catch {
      // Node and the community API can be warming up.
    }
    await delay(500, undefined, { signal: quitting.signal });
  }
  throw new Error('服务启动超时 ' + url);
}

async function checkPorts() {
  for (const url of [market, mindpack, ...(demo ? [] : ['http://127.0.0.1:24971'])]) {
    const { hostname, port } = new URL(url);
    await new Promise((resolve, reject) => {
      const socket = connect(Number(port), hostname);
      socket.setTimeout(5000);
      socket.once('connect', () => {
        socket.destroy();
        reject(new Error('地址已被占用 ' + url));
      });
      socket.once('error', error => {
        if (error.code === 'ECONNREFUSED') resolve();
        else reject(error);
      });
      socket.once('timeout', () => {
        socket.destroy();
        reject(new Error('无法检查本机端口 ' + url));
      });
    });
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop(0));
try {
  accessSync(mindpackEntry, constants.R_OK);
  if (!demo) {
    accessSync(executable, constants.X_OK);
    accessSync(python, constants.X_OK);
    if (config.explicitLibrary) accessSync(libcrypto, constants.R_OK);
  }
  await checkPorts();
  const localVault = resolve(runtime, 'mindpack-home');
  mkdirSync(localVault, { recursive: true, mode: 0o700 });
  launch('MindPack', resolve(root, 'mindpack'), [mindpackEntry, 'serve', '--port', toolPort],
    { MINDPACK_HOME: localVault, WEB3AI_MARKET_PORT: marketPort });
  launch('社区', resolve(root, 'market/community'), demo ? ['demo/server.js'] : ['rc2/server.mjs', '--isolated', executable],
    { PORT: marketPort, WEB3AI_PLUGIN: demo ? '' : 'isolated', ICE_SERVERS: '[]', XCHAIN_PYTHON: python,
      XCHAIN_OPENSSL_LIB: existsSync(libcrypto) ? libcrypto : '' });
  await Promise.all([ready(mindpack + '/'), ready(market + '/api/chain-status', demo ? 'demo' : 'isolated')]);
  console.log('Web3AI 已就绪 ' + market);
} catch (error) {
  if (!quitting.signal.aborted) {
    console.error(error.message);
    stop(1);
  }
}
