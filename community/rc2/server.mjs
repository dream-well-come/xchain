// 只在显式指定 RC2 模式时启动 Python SDK。浏览器不接触 RPC 凭证或签名器。
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createCommunity, hasAsset } from '../src/community.js';
import { createBoard } from '../src/board.js';
import { teamAuth, TeamError } from './team-auth.mjs';
import { pluginAuth } from './plugin-auth.mjs';
import { startWalletBridge } from './wallet-bridge.mjs';
import { seedConfig, privateBoard, workerEnv } from './seed.mjs';
import { serveDemo } from '../demo/server.js';

function bridge(args, env, site) {
  const worker = spawn(process.env.XCHAIN_PYTHON || 'python3',
    [site ? '-IB' : '-B', fileURLToPath(new URL('gateway.py', import.meta.url)), ...args], { env, stdio: ['pipe','pipe','inherit'] });
  return gatewayBridge(worker);
}

// A failed RPC stream has no safe request boundary. Retire it permanently, never replay writes.
export function gatewayBridge(worker) {
  const reader = createInterface({ input: worker.stdout });
  const lines = reader[Symbol.asyncIterator]();
  let stopped = false, notify;
  const failed = new Promise(resolve => { notify = resolve; });
  function stop(unexpected = false) {
    if (stopped) return;
    stopped = true;
    if (unexpected) notify();
    reader.close();
    worker.stdin.end();
  }
  const fail = () => stop(true);
  worker.once('error',fail);
  worker.once('exit',fail);
  worker.stdin.on('error',fail);
  worker.stdout.on('error',fail);
  reader.once('close',fail);
  async function next() {
    try {
      const row = await lines.next();
      if (row.done || stopped) throw Error();
      const value = JSON.parse(row.value);
      if (!value || typeof value !== 'object') throw Error();
      return value;
    } catch {
      fail();
      throw new TeamError('RC2 服务不可用，请核查原交易，勿重复付款',503);
    }
  }
  let tail = next().then(row => {
    if (row.ready !== true) throw Error('RC2 未就绪');
  });
  let waiting = 0;
  function call(data, check) {
    if (waiting >= 96) return Promise.reject(new TeamError('服务繁忙，请稍后核对原操作',503));
    waiting++;
    const result = tail.then(async () => {
      if (stopped || !worker.stdin.writable) throw new TeamError('RC2 服务已停止，请核对原交易',503);
      const payload = JSON.stringify(data) + '\n';
      check?.(); // Last synchronous check, immediately before dispatch to the signer.
      worker.stdin.write(payload);
      const response = await next();
      if (response.prompt) throw Object.assign(new Error('请在插件中确认'), {prompt:response.prompt});
      if (response.error) throw new Error(response.error);
      if (!Object.hasOwn(response,'result')) {
        fail();
        throw new TeamError('响应不完整，请核对原交易',503);
      }
      return response.result;
    });
    tail = result.catch(() => {}).finally(() => { waiting--; });
    return result;
  }
  return { call, ready:tail, failed, stop };
}

export function watchGateway(server, host, onFailure) {
  host.failed.then(() => {
    onFailure();
    server.close();
    server.closeAllConnections();
  });
}

export async function createHost({ isolated, provider, store }) {
  if (process.platform === 'win32') throw new Error('RC2 领款服务需要 Unix 套接字与文件锁，请在 Linux、macOS 或 WSL2 中运行');
  if (!!isolated === !!provider || (provider && !store)) {
    throw new Error('请指定 --isolated 和节点程序，或 --provider 和宿主模块并配置 XCHAIN_STORE');
  }
  process.umask(0o077);
  const site = seedConfig(process.env,provider,store);
  if (site) privateBoard(process.env.WEB3AI_LITE_HOME);
  const env = site ? workerEnv(process.env) : process.env;
  const pluginMode = process.env.WEB3AI_PLUGIN;
  if (pluginMode && pluginMode !== (isolated ? 'isolated' : 'team')) throw Error('插件环境与社区节点不符');
  const team = !pluginMode && provider && process.env.WEB3AI_TEAM === '1'
    ? teamAuth(process.env.WEB3AI_HOME,Number(process.env.PORT || 4173)) : null;
  const plugin = pluginMode
    ? pluginAuth((...args) => call(...args), Number(process.env.PORT), pluginMode, site) : null;
  const guard = plugin || team;
  const db = new DatabaseSync(isolated ? ':memory:' : resolve(store));
  const board = createBoard(db);
  db.exec('CREATE TABLE IF NOT EXISTS assets (owner TEXT, fingerprint TEXT, body TEXT, PRIMARY KEY(owner,fingerprint))');
  const assets = did => db.prepare('SELECT body FROM assets WHERE owner=?').all(did).map(r => JSON.parse(r.body));
  const gateway = bridge(isolated ? ['--isolated', isolated] : ['--provider', provider], env, site);
  const { call } = gateway;
  try { await gateway.ready; } catch (e) { gateway.stop(); db.close(); throw e; }
  // The wallet index warms independently. A slow or failed wallet must not
  // block the public market or retire the community gateway.
  const extension = plugin?.mode === 'team' ? startWalletBridge({site, env}) : null;

  // 对需求占用和点击重试，在同一宿主内串行重读与提交。
  let writes = Promise.resolve();
  let closed = false, healthRead;
  // Only the offline mode has a block producer. The command uses the same
  // serial gateway as funding and locking, with at most one queued poll.
  let sweeping = false;
  const expiry = setInterval(async () => {
    if (closed || sweeping) return;
    sweeping = true;
    try { await call({op:'expireUnpaid'}); }
    catch { if (!closed) console.error('未付款订单将在下次同步时重新核对'); }
    finally { sweeping = false; }
  }, 60000).unref();
  let ticking = false;
  const producer = isolated && plugin?.mode === 'isolated' && setInterval(async () => {
    if (closed || ticking) return;
    ticking = true;
    try { await call({op:'confirmTransfers'}); }
    catch { if (!closed) console.error('隔离链出块待核对'); }
    finally { ticking = false; }
  },3000).unref();
  const queued = (headers, did) => guard ? () => guard.checkQueued(headers, did) : undefined;
  let pendingWrites = 0;
  function enqueue(task) {
    if (pendingWrites >= 32) throw new TeamError('订单队列繁忙，请稍后核对原操作',503);
    pendingWrites++;
    const result = writes.then(task);
    writes = result.catch(() => {}).finally(() => { pendingWrites--; });
    return result;
  }
  return {
    team, plugin, extension, site,
    failed:gateway.failed,
    ...(team ? { teamHealth() {
      if (!healthRead) healthRead = call({op:'teamHealth'}).finally(() => { healthRead = null; });
      return healthRead;
    } } : {}),
    label: isolated ? 'RC2 隔离测试链' : 'RC2 · xctest2',
    async forRequest(headers, { strictIdentity = false, withBalance = true } = {}) {
      let approval;
      const expected = guard?.requireDid(headers);
      const did = await call({ op:'session', ...(plugin ? {pluginDid:expected} : team ? {teamDid:expected} : isolated
        ? {testDid:headers['x-demo-did'],strictIdentity} : {cookie:headers.cookie || ''}) }, queued(headers, expected));
      if (guard && did !== expected) throw new TeamError('钱包会话已失效',401);
      const authorized = request => {
        guard?.requireDid(headers,did);
        return call({ ...request,did }, queued(headers,did));
      };
      const guardedBoard = guard ? { ...board,
        post(input) { guard.checkQueued(headers,did); return board.post(input); },
        editDemand(input) { guard.checkQueued(headers,did); return board.editDemand(input); },
        saveSample(text) { guard.checkQueued(headers,did); return board.saveSample(text); },
      } : board;
      const community = createCommunity({
        board:guardedBoard, canEditListing:true,
        snapshot: async () => {
          // The signed-in extension supplies the combined spendable amount.
          // Do not block market reads on the older protocol-only RPC scan.
          const skipBalance = plugin?.mode === 'team' && (!withBalance || plugin.walletAccount(headers));
          const snapshot = await authorized({ op:'snapshot', ...(skipBalance ? {withBalance:false} : {}) });
          if (plugin && (snapshot.did !== did || snapshot.chain?.plugin !== true ||
              snapshot.chain.isolated !== (plugin.mode === 'isolated') ||
              snapshot.chain.team !== (plugin.mode === 'team'))) throw new TeamError('插件网络与当前社区身份不符',503);
          if (plugin && did !== 'visitor' && snapshot.sessionRevoked) {
            plugin.revoke(did);
            throw new TeamError('DID 权限变化，请在钱包完成核对后重新连接',401);
          }
          if (team && (snapshot.did !== did || snapshot.chain?.team !== true)) throw new TeamError('社区身份待核实',503);
          return { ...snapshot,assets:assets(did) };
        },
        saveAsset(asset) {
          guard?.checkQueued(headers,did);
          if (!hasAsset(assets(did), asset)) {
            db.prepare('INSERT INTO assets VALUES (?,?,?)').run(did, asset.fingerprint, JSON.stringify(asset));
          }
        },
        submit: (record, context) => authorized({ op:'submit',record,context,approval }),
        importRecord: (record, context, txId) => authorized({ op:'importRecord',txId,record,context }),
      });
      return {
        did,
        chainStatus: () => authorized({ op:'chainStatus' }),
        wallet: () => authorized({ op:'wallet' }),
        ...(team ? { walletAction(op,data) {
          if (!['quote','send','retry'].includes(op)) throw new TeamError('无效的钱包操作');
          return enqueue(() => authorized({op,data}));
        } } : {}),
        async read() {
          const state = await community.read();
          const account = plugin?.walletAccount(headers);
          if (account && state.did === did) state.chain.walletAccount = account;
          return state;
        },
        readSample: community.readSample,
        execute(input) {
          if (plugin) {
            approval = input._approval;
            delete input._approval;
          }
          return enqueue(() => community.execute(input));
        },
      };
    },
    transfer(did, data, headers) {
      guard?.requireDid(headers,did);
      const approval = plugin ? data._approval : undefined;
      if (plugin) delete data._approval;
      if (Object.hasOwn(data, 'secret')) throw new Error('禁止提交领取秘密原文，请更新客户端');
      const capability = plugin?.walletAccount(headers) ? {walletOrderFunding:true} : {};
      return call({ op: 'transfer', did, data, approval, ...capability }, queued(headers,did));
    },
    close() {
      // Ctrl+C can also be forwarded as SIGTERM by the unified launcher.
      if (closed) return;
      closed = true;
      clearInterval(expiry);
      clearInterval(producer);
      extension?.close();
      guard?.close();
      gateway.stop();
      db.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , mode, path] = process.argv;
  const host = await createHost({ isolated: mode === '--isolated' && path,
    provider: mode === '--provider' && path, store: process.env.XCHAIN_STORE });
  const server = serveDemo(host);
  server.once('close', () => host.close());
  watchGateway(server,host,() => {
    console.error('网关子进程意外退出，工作台停止接单。请先核对未确认的交易，再恢复服务。');
    process.exitCode = 1;
  });
  server.on('error', error => { console.error(error.message); host.close(); process.exitCode = 1; });
  for (const sig of ['SIGINT','SIGTERM']) process.once(sig, () => server.close());
}
