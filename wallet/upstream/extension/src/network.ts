// 网络与资金来源校验需独立专家审查。
// Compare the fixed RC2 team history with sdk/xchain/team.py and backend/server/service.py.
const genesis = '514f3100cc9c337459762a37d658d8c646fadc1b9aa57a282ab6372f00f24d9e'
const checkpoint = 'eb3ff50ffac03f757d5d0d509c9490b299fe24fa843622f079f78607a1b08224'
const teamAnchor = '59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6'
export const isolatedApi = 'http://127.0.0.1:24971'
export const followerApi = 'http://127.0.0.1:24972'
export const legacyApi = 'http://127.0.0.1:24961'

type Branch = { height: number; tip: string }
type Status = Branch & {
  network: string
  genesis: string
  checkpoint: string | null
  teamAnchor?: string | null
  lab?: boolean
}

export function validNetwork(value: unknown, api: string): value is Status {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Status
  if (
    v.network !== 'xctest2' ||
    v.genesis !== genesis ||
    !Number.isSafeInteger(v.height) ||
    typeof v.tip !== 'string' ||
    !/^[0-9a-f]{64}$/.test(v.tip) ||
    v.tip === '0'.repeat(64)
  )
    return false
  const isolated = v.lab === true && v.checkpoint === null && v.teamAnchor === null
  if (api === isolatedApi) return isolated && v.height >= 101
  // Keep the original 24961 ordinary-wallet compatibility contract.
  if (api === legacyApi) return v.height >= 102 && (v.checkpoint === checkpoint || isolated)
  if (api !== followerApi && !api.startsWith('https://')) return false
  return (
    (v.lab === undefined || v.lab === false) &&
    v.checkpoint === checkpoint &&
    v.teamAnchor === teamAnchor &&
    v.height >= 2073 &&
    (v.height !== 2073 || v.tip === teamAnchor)
  )
}
