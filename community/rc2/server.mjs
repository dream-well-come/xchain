// 只在显式指定 RC2 模式时启动 Python SDK。浏览器不接触 RPC 凭证或签名器。
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createCommunity, hasAsset } from '../src/community.js';
import { createBoard } from '../src/board.js';
import { serveDemo } from '../demo/server.js';

function bridge(args) {
  const worker = spawn(process.env.XCHAIN_PYTHON || 'python3',
    ['-B', fileURLToPath(new URL('gateway.py', import.meta.url)), ...args], { stdio: ['pipe','pipe','inherit'] });
  const lines = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
  let stopped = false;
  worker.on('error', () => { stopped = true; });
  worker.stdin.on('error', () => { stopped = true; });
  async function next() {
    const row = await lines.next();
    if (row.done || stopped) throw new Error('RC2 服务不可用，请核查节点和钱包，勿重复付款');
    return JSON.parse(row.value);
  }
  let tail = next().then(row => {
    if (!row.ready) throw new Error('RC2 未就绪');
  });
  function call(data) {
    const result = tail.then(async () => {
      if (stopped || !worker.stdin.writable) throw new Error('RC2 服务已停止');
      worker.stdin.write(JSON.stringify(data) + '\n');
      const response = await next();
      if (response.error) throw new Error(response.error);
      return response.result;
    });
    tail = result.catch(() => {});
    return result;
  }
  return { call, ready: tail, stop: () => worker.stdin.end() };
}

export async function createHost({ isolated, provider, store }) {
  if (process.platform === 'win32') throw new Error('RC2 领款服务需要 Unix 套接字与文件锁，请在 Linux、macOS 或 WSL2 中运行');
  if (!!isolated === !!provider || (provider && !store)) {
    throw new Error('请指定 --isolated 和节点程序，或 --provider 和宿主模块并配置 XCHAIN_STORE');
  }
  process.umask(0o077);
  const db = new DatabaseSync(isolated ? ':memory:' : resolve(store));
  const board = createBoard(db);
  db.exec('CREATE TABLE IF NOT EXISTS assets (owner TEXT, fingerprint TEXT, body TEXT, PRIMARY KEY(owner,fingerprint))');
  const assets = did => db.prepare('SELECT body FROM assets WHERE owner=?').all(did).map(r => JSON.parse(r.body));
  const gateway = bridge(isolated ? ['--isolated', isolated] : ['--provider', provider]);
  const { call } = gateway;
  try { await gateway.ready; } catch (e) { gateway.stop(); db.close(); throw e; }

  // 对需求占用和点击重试，在同一宿主内串行重读与提交。
  let writes = Promise.resolve();
  return {
    label: isolated ? 'RC2 隔离测试链' : 'RC2 · xctest2',
    async forRequest(headers) {
      const did = await call({ op: 'session', ...(isolated
        ? { testDid: headers['x-demo-did'] } : { cookie: headers.cookie || '' }) });
      const community = createCommunity({
        board, canEditListing:true,
        snapshot: async () => ({ ...await call({ op: 'snapshot', did }), assets: assets(did) }),
        saveAsset(asset) {
          if (!hasAsset(assets(did), asset)) {
            db.prepare('INSERT INTO assets VALUES (?,?,?)').run(did, asset.fingerprint, JSON.stringify(asset));
          }
        },
        submit: (record, context) => call({ op: 'submit', did, record, context }),
        importRecord: (record, context, txId) => call({ op: 'importRecord', did, txId, record, context }),
      });
      return {
        read: community.read,
        readSample: community.readSample,
        execute(input) {
          const result = writes.then(() => community.execute(input));
          writes = result.catch(() => {});
          return result;
        },
      };
    },
    transfer(did, data) {
      if (Object.hasOwn(data, 'secret')) throw new Error('禁止提交领取秘密原文，请更新客户端');
      return call({ op: 'transfer', did, data });
    },
    close() { gateway.stop(); db.close(); },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , mode, path] = process.argv;
  const host = await createHost({ isolated: mode === '--isolated' && path,
    provider: mode === '--provider' && path, store: process.env.XCHAIN_STORE });
  const server = serveDemo(host);
  server.on('close', () => host.close());
  server.on('error', error => { console.error(error.message); host.close(); process.exitCode = 1; });
  for (const sig of ['SIGINT','SIGTERM']) process.once(sig, () => server.close());
}
