// Compiled only inside the trusted, patched temporary upstream source tree.
import { bytesToHex } from '@noble/hashes/utils.js'
import { lockingScript, signFunding, type Quote, type Coin } from './core'
import { balance, journal, money, type Snapshot } from './api'
import { open, pack, validate } from './vault'
import { proposal, type Proposal } from './proposal'
import { checkInputs, pendingOrdinary, receiptFor, same, type Saved } from './reservations'

const el = (id:string) => document.getElementById(id)!
const input = (id:string) => el(id) as HTMLInputElement
const button = (id:string) => el(id) as HTMLButtonElement
const text = (id:string, value:string) => { el(id).textContent=value }
const status = (value:string) => text('status',value)
const show = (amount:number) => money(amount)+' 测试币'
const limit = 2100000000000000
const message = (op:string) => chrome.runtime.sendMessage({op})
let dead=false, signing=false, expires=0, reviewed=false
const clear = () => { input('password').value='' }
function stop(reason:string) {
  dead=true
  clear()
  el('auth').hidden=true
  el('final').hidden=true
  status(reason)
}
const failure = (error:unknown) => error instanceof Error ? error.message : '无法核验备款，请重新发起。'
async function checkLive() {
  if (dead || Date.now()>=expires || !await message('ping').catch(()=>false)) {
    stop('申请已过期或申请页面已关闭，请从原订单重新发起。')
    throw Error('本次授权已失效。')
  }
}
async function leave() {
  clear()
  const current=await chrome.tabs.getCurrent()
  if (current?.id!=null) await chrome.tabs.remove(current.id)
}
button('cancel').onclick=async()=>{
  if (signing) return
  stop('已拒绝本次申请')
  await message('cancel').catch(()=>{})
  await leave()
}
window.addEventListener('pagehide',()=>{ dead=true; clear() })

function quote(p:Proposal, s:Snapshot):Quote {
  const amount=Number(p.price)+100000, fee=50000
  if (s.feePerKb<1000 || s.feePerKb>100000 || s.dust!==3829 ||
      s.available>limit || s.pending>limit || s.immature>limit ||
      s.available+s.reserved+s.pending+s.immature>limit) throw Error('余额或费率无效，已停止备款。')
  if (pendingOrdinary(s)) throw Error('请先核查上一笔转出的确认状态。')
  const own=bytesToHex(lockingScript(s.address))
  const unique = new Set<string>()
  const coins = s.utxos.map(c=>{
    const k=c.txid+':'+c.vout
    if (c.amount<=0 || c.vout>0xffffffff || c.script!==own || unique.has(k) ||
      Object.keys(c).sort().join(',')!=='amount,script,txid,vout') throw Error('付款输入重复、归属不符或包含其他资产。')
    unique.add(k)
    return Object.freeze({txid:c.txid,vout:c.vout,script:c.script,amount:c.amount})
  }).sort((a,b)=>b.amount-a.amount || a.txid.localeCompare(b.txid) || a.vout-b.vout)
  const inputs:Coin[]=[]
  let total=0
  for (const c of coins.slice(0,4)) {
    total+=c.amount
    inputs.push(c)
    const change=total-amount-fee
    if (change<0 || (change>0 && change<3829)) continue
    const size=10+3783*inputs.length+44+51+(change?46:0)
    if (Math.ceil(size*s.feePerKb/1000)>fee) throw Error('网络要求的手续费高于固定备款费。')
    Object.freeze(inputs)
    return Object.freeze({inputs,to:p.marketAddress,amount,fee,change})
  }
  if (s.reservations.length) throw Error('已排除其他订单的预留输入，可用余额或找零不足。请在钱包首页核账。')
  throw Error('可用余额不足、找零低于 '+show(3829)+' 或需要超过 4 个输入。')
}
async function run() {
  const data=await message('read')
  const p=proposal(data?.proposal)
  if (!p || !Number.isSafeInteger(data.expires)) throw Error('无有效社区订单，请从订单详情发起。')
  expires=data.expires
  const pulse=window.setInterval(()=>{
    if (dead) clearInterval(pulse)
    else checkLive().catch(()=>clearInterval(pulse))
  },12000)
  window.setTimeout(()=>{ if (!dead) stop('授权已过期，请重新核对原订单。') },Math.max(0,expires-Date.now()))
  try { lockingScript(p.marketAddress,true) } catch { throw Error('收款地址必须是完整、校验正确的团队链市场地址。') }
  const key='web3ai.fund.'+p.orderId
  const read=async()=> {
    const state=await chrome.storage.local.get(['vault',key])
    if (!state.vault) throw Error('请先在扩展内创建或恢复钱包。')
    const vault=validate(state.vault)
    const saved=state[key] as Saved|undefined
    if (saved && (!same(saved.proposal,p) || saved.address!==vault.address)) throw Error('此订单已有其他授权记录，已拒绝更改。')
    const snapshot=await balance(vault.address)
    if (saved) return {vault,saved,q:saved.quote}
    if (await journal()) throw Error('上一笔付款尚未核清，请先检查原交易。')
    return {vault,saved,q:quote(p,snapshot)}
  }
  const prior=await navigator.locks.request('xchain-payment',read)
  await checkLive()
  const {q,saved,vault}=prior
  for (const [id,value] of Object.entries({order:p.orderId,buyer:p.buyer,terms:p.termsHash,to:p.marketAddress,
    from:vault.address,price:show(Number(p.price)),fundingFee:show(q.fee),lockFee:show(Number(p.lockFee)),
    settleFee:show(Number(p.settleFee)),deposit:show(q.amount),change:show(q.change),total:show(q.amount+q.fee),
    count:q.inputs.length+' 个普通币输入'})) text(id,value)
  text('action',saved?'重新交付原签名':'授权订单备款')
  text('approve',saved?'确认交付原签名':'确认签名并交给社区')
  text('confirmAmount',show(q.amount+q.fee))
  text('confirmAddress',p.marketAddress)
  el('details').hidden=false
  el('auth').hidden=false
  status(saved?'已找到此订单的加密记录。本次只交付原签名，不再签名。':'请对照订单详情和工作台「市场账户地址」核对信息。')
  button('review').onclick=()=>{
    if (dead || signing || reviewed) return
    if (input('suffix').value!==p.marketAddress.slice(-6)) return status('请核对收款市场地址末 6 位。')
    if (!input('consent').checked || !input('password').value) return status('请输入钱包密码并确认收款地址和退款去向。')
    reviewed=true
    el('auth').hidden=true
    el('final').hidden=false
    status('请再次确认总支出和市场账户。授权后社区可提交这笔交易。')
    button('approve').focus()
  }
  button('approve').onclick=async()=>{
    if (!reviewed || signing || dead) return
    signing=true
    button('approve').disabled=button('cancel').disabled=true
    status('正在核验原始条款、钱包和链上余额…')
    try {
      await navigator.locks.request('xchain-payment',async()=>{
        await checkLive()
        const current=await read()
        if (!same(current,prior)) throw Error('钱包或付款输入发生变化，请重新发起。')
        const seed=await open(vault,input('password').value)
        clear()
        try {
          await checkLive()
          let result:{raw:string;txId:string}
          if (saved) {
            result=await receiptFor(seed,saved)
          } else {
            await checkInputs(seed,vault.address,q.inputs)
            await checkLive()
            const {raw,txid}=signFunding(seed,q,p.termsHash)
            result={raw,txId:txid}
            const encrypted=await pack(seed,{txid,to:q.to,amount:q.amount,fee:q.fee,time:Math.floor(Date.now()/1000)},
              JSON.stringify({...result,proposal:p,quote:q,address:vault.address}))
            await chrome.storage.local.set({[key]:{proposal:p,quote:q,address:vault.address,encrypted}})
          }
          await checkLive()
          if (!await chrome.runtime.sendMessage({op:'signed',...result})) throw Error('未能交付，请从原订单重新获取原签名。')
          stop('签名已交付，请在社区查看广播和确认结果。')
        } finally { seed.fill(0) }
      })
      await leave()
    } catch (error) {
      clear()
      if (!dead) {
        status(failure(error))
        reviewed=false
        el('auth').hidden=false
        el('final').hidden=true
        input('consent').checked=false
      }
    } finally {
      signing=false
      button('approve').disabled=button('cancel').disabled=false
    }
  }
}
run().catch(error=>stop(failure(error)))
