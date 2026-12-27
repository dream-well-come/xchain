import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const host = '127.0.0.1';
const genesis = '7c819d69817c34c54c63167d5e148b1506e2d712805106b780635c6acf9cfab2';

async function freePorts() {
  const sockets = [];
  try {
    for (let i = 0; i < 4; i++) {
      const socket = createServer().listen(0, host);
      sockets.push(socket);
      await once(socket, 'listening');
    }
    return sockets.map(s => s.address().port);
  } finally {
    for (const s of sockets) s.close();
  }
}

export async function withPrivateNodes(sdk, fn) {
  const binary = process.env.XCHAIN_NODE;
  if (!binary || !isAbsolute(binary)) throw new Error('请将 XCHAIN_NODE 设为 bitcoind 的绝对路径');
  const [primaryPort, peerPort, p2p, onion] = await freePorts();
  const root = await mkdtemp(join(tmpdir(), 'ds-xcpriv-'));
  const nodes = [];

  async function waitFor(label, probe) {
    let detail = '';
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline && !nodes.some(n => n.failure)) {
      try {
        const value = await probe();
        if (value) return value;
      } catch (e) { detail = e.message; }
      await sleep(100);
    }
    const tails = nodes.map(n => [n.name, n.failure, n.log].filter(Boolean).join('\n')).join('\n');
    throw new Error((label + '失败 ' + detail + '\n' + tails).replace(/__cookie__:[0-9a-f]+/gi, '[已隐藏]'));
  }

  async function start(name, port, network) {
    const dir = join(root, name), cookie = join(dir, 'rpc.cookie');
    await mkdir(dir);
    const child = spawn(binary, [
      '-xcpriv', '-txindex=1', '-server=1', '-printtoconsole=1', '-datadir=' + dir,
      '-rpcport=' + port, '-rpcbind=' + host, '-rpcallowip=' + host, '-rpccookiefile=' + cookie,
      '-onlynet=ipv4', '-dnsseed=0', '-dns=0', '-discover=0', '-listenonion=0', '-upnp=0', '-natpmp=0',
      ...network,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    const node = { name, child, log: '', stopped: new Promise(resolve => child.once('close', resolve)) };
    nodes.push(node);
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', chunk => { node.log = (node.log + chunk).slice(-1800); });
    }
    child.once('error', e => { node.failure = e.message; });
    child.once('exit', (code, signal) => { node.failure = '节点退出 ' + (signal ?? code); });
    // 节点在隔离目录生成一次性随机凭据，不在命令行或配置文件中传入密码。
    const auth = await waitFor(name + ' RPC 认证', () => readFile(cookie, 'utf8'));
    const url = 'http://' + auth.trim() + '@' + host + ':' + port;
    const rpc = new sdk.Rpc(url);
    // SDK 的 fetch 未指定超时。单次请求无响应时也必须进入 finally 关闭临时节点。
    const call = rpc.call.bind(rpc);
    rpc.call = async (method, ...params) => {
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(name + ' RPC 超时 ' + method)), 15000);
      });
      try { return await Promise.race([call(method, ...params), timeout]); }
      finally { clearTimeout(timer); }
    };
    const info = await waitFor(name + ' RPC 启动', () => rpc.call('getblockchaininfo'));
    if (info.chain !== 'xcpriv' || await rpc.call('getblockhash', 0) !== genesis) {
      throw new Error(name + ' 网络或创世块不匹配');
    }
    return { rpc, url };
  }

  try {
    // 禁用 Tor 后节点仍会绑定默认 onion 端口，为其另设本机临时端口。
    const { rpc, url } = await start('primary', primaryPort, [
      '-listen=1', '-connect=0', '-port=' + p2p, '-bind=' + host + ':' + p2p,
      '-bind=' + host + ':' + onion + '=onion',
    ]);
    const { rpc: peer, url: peerUrl } = await start('peer', peerPort, ['-listen=0', '-connect=' + host + ':' + p2p]);
    await waitFor('私链互连', async () => {
      const [a, b] = await Promise.all([rpc.call('getpeerinfo'), peer.call('getpeerinfo')]);
      return a.some(p => p.inbound && p.version > 0 && p.addr.startsWith(host + ':')) &&
        b.some(p => !p.inbound && p.version > 0 && p.addr === host + ':' + p2p);
    });
    const sync = () => waitFor('私链同步', async () => {
      const [a, b] = await Promise.all([rpc.call('getbestblockhash'), peer.call('getbestblockhash')]);
      return a === b && a;
    });
    await sync();
    return await fn({ rpc, peer, sync, url, peerUrl });
  } finally {
    await Promise.all(nodes.map(async ({ child, stopped }) => {
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), 10000);
      await stopped;
      clearTimeout(force);
    }));
    await rm(root, { recursive: true, force: true });
  }
}
