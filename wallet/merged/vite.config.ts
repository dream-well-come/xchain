import { defineConfig } from 'vite'
import { followerApi } from './src/network'
import { createHash } from 'node:crypto'
import { market, remote, communities } from './src/routes'

const icons = Object.fromEntries([16, 32, 48, 128].map(n => [n, 'icon' + n + '.png']))
const version = '2.2.7'
const variant = communities.length === 1 && !market.startsWith('https:') ? '' : '-' + createHash('sha256').update(communities.join(',')).digest('hex').slice(0, 12)
const worker = 'protocol-unified-' + version + variant + '.js'
const manifest = {
  manifest_version: 3,
  minimum_chrome_version: '120',
  name: market.startsWith('https:') ? 'xChain 通用钱包 · Web3AI 种子版' : 'xChain 通用钱包 · Web3AI 团队版',
  version,
  description: '团队测试币收发、领币、社区余额、DID 授权和订单签名。仅供 xctest2 测试。',
  permissions: ['storage'],
  optional_host_permissions: ['https://*/*'],
  host_permissions: [market + '/*', remote + '/*', followerApi + '/*'],
  icons,
  action: { default_title: 'xChain 团队钱包', default_popup: 'index.html', default_icon: icons },
  background: { service_worker: worker, type: 'module' },
  externally_connectable: { matches: communities.map(site => site + '/*') },
  content_security_policy: {
    extension_pages:
      "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; connect-src " +
      market + ' ' + remote + ' ' + followerApi + " https:; img-src 'self' data:; style-src 'self' 'unsafe-inline'",
  },
}

export default defineConfig({
  base: './',
  build: {
    target: 'chrome120',
    outDir: 'dist-unified',
    modulePreload: false,
    rollupOptions: {
      input: { index: 'index.html', refund: 'refund.html', recovery: 'recovery.html', protocol: 'protocol.html', 'protocol-worker': 'src/protocol/worker.ts' },
      output: {
        entryFileNames: chunk =>
          chunk.name === 'protocol-worker' ? worker : 'assets/[name]-[hash].js',
      },
    },
  },
  define: {
    // Preserve the 2.1 team backup and journal namespace. All network calls
    // use routes.ts, never this historical identifier or backup metadata.
    __API__: JSON.stringify(followerApi),
    __FAUCET__: JSON.stringify('https://faucet.xchain-team.workers.dev'),
    __LAB__: 'false',
    __FOLLOWER__: 'true',
  },
  plugins: [{
    name: 'wallet',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'manifest.json', source: JSON.stringify(manifest, null, 2) })
    },
  }],
})
