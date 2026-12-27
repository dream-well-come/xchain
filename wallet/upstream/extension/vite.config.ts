import { defineConfig } from 'vite'
import { followerApi, isolatedApi, legacyApi } from './src/network'

// Build a single-origin package. The lab never silently connects to a team node.
const endpoint = (value: string, local: string) => {
  const u = new URL(value || local)
  if (u.origin !== (value || local) || (u.origin !== local && u.protocol !== 'https:'))
    throw Error('需提供不带路径的 HTTPS 地址')
  if (u.hostname.replace(/\.$/, '') === 'soa-influenced-inclusion-creatures.trycloudflare.com')
    throw Error('旧钱包入口仅可用于核对历史记录，请配置新的固定 HTTPS 地址')
  return u.origin
}
const url = process.env.WALLET_ORIGIN || legacyApi
const api = endpoint(url, [isolatedApi, followerApi].includes(url) ? url : legacyApi)
const local = api.startsWith('http:')
const follower = api === followerApi
const dedicated = follower || api === isolatedApi
if (dedicated && process.env.FAUCET_ORIGIN) throw Error('专用回环构建不接入领币服务')
const faucet = dedicated ? '' : endpoint(process.env.FAUCET_ORIGIN || '', 'http://127.0.0.1:24962')
if (!dedicated && local !== faucet.startsWith('http:')) throw Error('请同时设置服务和领币地址')
const label = follower
  ? '团队测试链 · 本机跟随节点'
  : api === isolatedApi
    ? '本机隔离链'
    : local
      ? '本地测试'
      : '团队测试'
const icons = Object.fromEntries([16, 32, 48, 128].map((n) => [n, 'icon' + n + '.png']))
const manifest = {
  manifest_version: 3,
  minimum_chrome_version: '120',
  name: 'xChain 通用钱包 · ' + label,
  version: '2.1.0',
  description: 'xChain RC2 测试钱包。收发、网页授权和加密备份恢复。',
  permissions: ['storage'],
  host_permissions: [api + '/*'],
  icons,
  action: { default_title: 'xChain 通用钱包', default_popup: 'index.html', default_icon: icons },
  background: { service_worker: 'protocol-worker.js', type: 'module' },
  // Restrict the manifest and independently re-check sender.origin in the worker.
  // HTTPS builds have no web-accessible signing entry point.
  ...(local
    ? {
        externally_connectable: { matches: ['http://127.0.0.1:4178/*', 'http://127.0.0.1:4179/*'] },
      }
    : {}),
  content_security_policy: {
    extension_pages:
      "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; connect-src " +
      api +
      "; img-src 'self' data:; style-src 'self' 'unsafe-inline'",
  },
}
export default defineConfig({
  base: './',
  build: {
    target: 'chrome120',
    outDir: follower ? 'dist-team' : 'dist',
    modulePreload: false,
    rollupOptions: {
      input: {
        index: 'index.html',
        protocol: 'protocol.html',
        'protocol-worker': 'src/protocol/worker.ts',
      },
      output: {
        entryFileNames: (chunk) =>
          chunk.name === 'protocol-worker' ? 'protocol-worker.js' : 'assets/[name]-[hash].js',
      },
    },
  },
  define: {
    __API__: JSON.stringify(api),
    __FAUCET__: JSON.stringify(faucet),
    __LAB__: JSON.stringify(local && !follower),
    __FOLLOWER__: JSON.stringify(follower),
  },
  plugins: [
    {
      name: 'wallet',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'manifest.json',
          source: JSON.stringify(manifest, null, 2),
        })
      },
    },
  ],
})
