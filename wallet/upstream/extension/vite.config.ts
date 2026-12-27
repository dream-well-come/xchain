import { defineConfig } from 'vite'

// Build a single-origin package. The lab never silently connects to a team node.
const endpoint = (value: string, local: string) => {
  const u = new URL(value || local)
  if (u.origin !== (value || local) || (u.origin !== local && u.protocol !== 'https:'))
    throw Error('需提供不带路径的 HTTPS 地址')
  if (u.hostname.replace(/\.$/, '') === 'soa-influenced-inclusion-creatures.trycloudflare.com')
    throw Error('旧钱包入口仅可用于核对历史记录，请配置新的固定 HTTPS 地址')
  return u.origin
}
const api = endpoint(process.env.WALLET_ORIGIN || '', 'http://127.0.0.1:24961')
const local = api.startsWith('http:')
const faucet = endpoint(process.env.FAUCET_ORIGIN || '', 'http://127.0.0.1:24962')
if (local !== faucet.startsWith('http:')) throw Error('请同时设置服务和领币地址')
const icons = Object.fromEntries([16, 32, 48, 128].map((n) => [n, 'icon' + n + '.png']))
const manifest = {
  manifest_version: 3,
  minimum_chrome_version: '120',
  name: 'xChain 钱包 · ' + (local ? '本地测试' : '团队测试'),
  version: '1.2.0',
  description: 'xChain RC2 原生测试币钱包。浏览器内签名、加密备份与恢复。',
  permissions: ['storage'],
  host_permissions: [new URL(api).protocol + '//' + new URL(api).hostname + '/*'],
  icons,
  action: { default_title: 'xChain 钱包', default_popup: 'index.html', default_icon: icons },
  background: { service_worker: 'worker.js' },
  content_security_policy: {
    extension_pages:
      "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; connect-src " +
      api +
      "; img-src 'self' data:; style-src 'self' 'unsafe-inline'",
  },
}
export default defineConfig({
  base: './',
  build: { target: 'chrome120', modulePreload: false },
  define: {
    __API__: JSON.stringify(api),
    __FAUCET__: JSON.stringify(faucet),
    __LAB__: JSON.stringify(local),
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
