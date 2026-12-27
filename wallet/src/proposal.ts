// The website may only describe this one fixed operation, never a transaction.
export type Proposal = Readonly<{
  version: 1; network: 'xctest2'; orderId: string; buyer: string; marketAddress: string
  termsHash: string; price: string; fundingFee: '50000'; lockFee: '50000'; settleFee: '50000'
}>
const fields = ['version','network','orderId','buyer','marketAddress','termsHash','price','fundingFee','lockFee','settleFee']
export function exact(input: unknown, allowed: string[]): input is Record<string, unknown> {
  return !!input && typeof input === 'object' && !Array.isArray(input) &&
    Object.keys(input).length === allowed.length && allowed.every(key => Object.hasOwn(input,key))
}
const digest = (value: unknown) => typeof value==='string' && /^[0-9a-f]{64}$/.test(value)
export function proposal(value: unknown): Proposal | undefined {
  if (!exact(value,fields) || value.version!==1 || value.network!=='xctest2' ||
    typeof value.orderId!=='string' || !/^[a-f0-9]{32}$/.test(value.orderId) ||
    !digest(value.buyer) || !digest(value.termsHash) ||
    typeof value.marketAddress!=='string' || !/^xctesttwo:p[0-9a-z]{60}$/.test(value.marketAddress) ||
    typeof value.price!=='string' || !/^[1-9][0-9]{0,15}$/.test(value.price) ||
    Number(value.price)<3827 || Number(value.price)>2100000000000000-150000 ||
    value.fundingFee!=='50000' || value.lockFee!=='50000' || value.settleFee!=='50000') return
  return Object.freeze(Object.fromEntries(fields.map(k=>[k,value[k]]))) as Proposal
}
