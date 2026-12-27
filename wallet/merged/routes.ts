// Network destinations are constants. Never take a service URL from a site or backup.
export const remote = 'https://wallet.xchain-team.workers.dev'
export const market = 'http://127.0.0.1:4178'
// Optional site permissions are appended only to the temporary custom build.
export const communities: string[] = [market]
export const bridge = market + '/api/extension'
export type Route = 'remote' | 'community'

export function endpoint(route: Route) {
  if (route === 'remote') return remote
  if (route === 'community') return bridge
  throw Error('请选择团队服务')
}

export function headers(route: Route, json: boolean) {
  const h = new Headers()
  if (route === 'community') h.set('X-Web3AI-Wallet', '2.2')
  if (json) h.set('Content-Type', 'application/json')
  return h
}

// A saved follower profile never silently starts disclosing its public address to HTTPS.
export async function preferredRoute(existing: boolean): Promise<Route> {
  const { teamRoute, sending } = await chrome.storage.local.get(['teamRoute', 'sending'])
  if (sending) return sending.route === 'remote' ? 'remote' : 'community'
  if (teamRoute === 'community' || teamRoute === 'remote') return teamRoute
  return existing ? 'community' : 'remote'
}
