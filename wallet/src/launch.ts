// External callers can only open the wallet or propose a fixed funding operation.
// The approval page receives no transaction bytes, digest to sign or external URL.
import { exact, proposal, type Proposal } from './proposal'
const pages: ReadonlySet<string | undefined> = new Set([4173,4178,4191,4196,4197,4198].map(port=>'http://127.0.0.1:'+port+'/wallet.html'))
const site = 'http://127.0.0.1:4197'
let launching = false
type Session = {
  source: number; url: string; tab?: number; doc?: string; proposal: Proposal
  expires: number; respond: (value?: unknown)=>void
}
let active: Session | undefined
function finish(request: Session, value?: unknown) {
  if (active !== request) return
  active = undefined
  request.respond(value)
}
function permitted(sender: chrome.runtime.MessageSender) {
  return sender.origin===site && sender.url?.split('#',1)[0]===site+'/' &&
    Number.isInteger(sender.tab?.id) && sender.tab!.id!>=0
}
chrome.runtime.onMessageExternal.addListener((message, sender, respond) => {
  if (sender.id || sender.frameId!==0) return false
  if (permitted(sender)) {
    if (exact(message,['action']) && message.action==='web3ai.capabilities') {
      respond({funding:1})
      return false
    }
    if (active || !exact(message,['action','proposal']) || message.action!=='web3ai.fund') return false
    const p=proposal(message.proposal)
    if (!p) return false
    const request: Session = {
      source:sender.tab!.id!, url:chrome.runtime.getURL('fund.html')+'#'+crypto.randomUUID(),
      proposal:p, expires:Date.now()+180000, respond,
    }
    active=request
    setTimeout(()=>finish(request),180000)
    chrome.tabs.create({url:request.url,active:true}).then(tab=>{
      if (tab.id===undefined) finish(request)
      else request.tab=tab.id
    },()=>finish(request))
    return true
  }
  if (!pages.has(sender.url) || sender.origin!==new URL(sender.url!).origin || !exact(message,['action'])) return false
  if (message.action==='web3ai.version') respond({version:chrome.runtime.getManifest().version})
  else if (message.action==='web3ai.local') respond({gateway:'xctest2-local-r9'})
  else if (message.action==='web3ai.open' && !launching && !active) {
    launching=true
    chrome.tabs.create({url:chrome.runtime.getURL('index.html')})
      .then(()=>respond({opened:true}),()=>respond({opened:false})).finally(()=>{ launching=false })
    return true
  }
  return false
})
chrome.tabs.onRemoved.addListener(id=>{
  if (active && (active.source===id || active.tab===id)) finish(active)
})
chrome.tabs.onUpdated.addListener((id,change)=>{
  if (active?.source===id && (change.status==='loading' || (change.url && change.url.split('#',1)[0]!==site+'/'))) finish(active)
})
chrome.runtime.onMessage.addListener((msg,sender,respond)=>{
  const r=active
  if (!r || Date.now()>=r.expires || sender.id!==chrome.runtime.id || sender.frameId!==0 ||
      !sender.documentId || sender.url!==r.url || r.tab===undefined || sender.tab?.id!==r.tab) return false
  if (msg?.op==='read' && !r.doc) {
    r.doc=sender.documentId
    respond({proposal:r.proposal,expires:r.expires})
  } else if (r.doc===sender.documentId) {
    if (msg?.op==='ping') respond(true)
    else if (msg?.op==='cancel') { finish(r); respond(true) }
    else if (msg?.op==='signed' && typeof msg.raw==='string' && /^[0-9a-f]{2,40000}$/.test(msg.raw) &&
      /^[0-9a-f]{64}$/.test(msg.txId)) {
      finish(r,{raw:msg.raw,txId:msg.txId})
      respond(true)
    }
  }
  return false
})
