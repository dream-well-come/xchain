import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// 启动参数和环境变量优先。仅允许本机演示和隔离链，不在这里存放身份、口令或节点凭据。
export function runtimeConfig(root, args, env = process.env) {
  let config = {};
  try {
    config = JSON.parse(readFileSync(resolve(root, '.runtime/config.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('无法读取 .runtime/config.json，请检查 JSON 格式和文件权限。');
  }
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      Object.keys(config).some(k => !['mode', 'node', 'python', 'libcrypto'].includes(k)) ||
      Object.values(config).some(v => typeof v !== 'string' || !v.trim() || v.includes('\0')) ||
      (config.mode && !['isolated', 'demo'].includes(config.mode))) {
    throw new Error('请核对 .runtime/config.json。仅支持 mode（isolated 或 demo）、node、python、libcrypto。');
  }
  const [flag = '--' + (config.mode || 'isolated'), ...extra] = args;
  if (!['--demo', '--isolated'].includes(flag) || extra.length) {
    throw new Error('用法  node start.mjs [--demo | --isolated]');
  }
  const path = (override, local, standard) => override ? resolve(override) : resolve(root, local || standard);
  const library = process.platform === 'darwin' ? 'libcrypto.3.dylib' : 'libcrypto.so.3';
  return {
    demo: flag === '--demo',
    node: path(env.XCHAIN_BIN, config.node, '.runtime/node/src/bitcoind'),
    python: path(env.XCHAIN_PYTHON, config.python, '.runtime/wallet-python/bin/python'),
    libcrypto: path(env.XCHAIN_OPENSSL_LIB, config.libcrypto, '.runtime/lib/' + library),
    explicitLibrary: Boolean(env.XCHAIN_OPENSSL_LIB || config.libcrypto),
  };
}
