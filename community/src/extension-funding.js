// The extension approves the funding leg. The original buyer retains lock/refund authority.
import { extensionId } from './wallet-release.js';
import { addressType } from './wallet-team.js';

export function matchesProposal(p, order, marketAddress) {
  return !!p && Object.keys(p).sort().join(',') ===
    'buyer,fundingFee,lockFee,marketAddress,network,orderId,price,settleFee,termsHash,version' &&
    p.network === 'xctest2' && p.version === 1 && p.orderId === order.id &&
    p.buyer === order.buyer && p.marketAddress === marketAddress &&
    addressType(p.marketAddress) === 'P2SH32' && p.price === order.amount &&
    p.termsHash === order.termsHash && /^[0-9a-f]{64}$/.test(p.termsHash) &&
    ['fundingFee','lockFee','settleFee'].every(k => p[k] === order[k] && p[k] === '50000');
}

function ask(message, ms, signal) {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise(resolve => {
    const finish = reply => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      resolve(reply);
    };
    const cancel = () => finish(null);
    const timer = setTimeout(cancel,ms);
    signal.addEventListener('abort', cancel, {once:true});
    try {
      chrome.runtime.sendMessage(extensionId,message,reply => finish(chrome.runtime.lastError ? null : reply));
    } catch { cancel(); }
  });
}

export async function canFund(signal) {
  if (location.origin !== 'http://127.0.0.1:4197' || location.pathname !== '/' ||
      location.search || window !== window.top || signal.aborted || !globalThis.chrome?.runtime?.sendMessage) return false;
  return (await ask({action:'web3ai.capabilities'},3000,signal))?.funding === 1;
}

export async function fundingProposal(trade, service, chain, fields, signal) {
  const fresh = await service.read();
  const order = fresh.trades.find(t => t.id === trade.id);
  signal.throwIfAborted();
  if (!fresh.chain?.team || fresh.chain.isolated !== false || !order || order.status !== 'ordered' ||
      fresh.did !== trade.buyer || order.fundingPending || order.termsTxId ||
      (trade.termsHash && trade.termsHash !== order.termsHash) || order.buyer !== trade.buyer || order.amount !== trade.amount || order.listingId !== trade.listingId ||
      order.seller !== trade.seller) throw Error('订单或身份已有变化，请返回交易核对。');
  const response = await fetch('/api/wallet', {signal:AbortSignal.any([signal,AbortSignal.timeout(30000)]),
    cache:'no-store',redirect:'error',credentials:'same-origin'});
  if (!response.ok) throw Error('钱包暂不可核对，请稍后再试。');
  const wallet = await response.json();
  if (wallet.did !== fresh.did || wallet.mode !== 'team' || wallet.network !== 'xctest2' || !wallet.connected)
    throw Error('团队账户不一致，已停止备款。');
  signal.throwIfAborted();
  const {proposal,status} = await chain('extensionQuote',fields);
  signal.throwIfAborted();
  if (status !== 'ordered' || !matchesProposal(proposal,order,wallet.marketAddress)) throw Error('备款地址或签单摘要不符。');
  return Object.freeze(proposal);
}

export async function fundWithExtension(proposal, chain, fields, signal) {
  const result = await ask({action:'web3ai.fund',proposal},190000,signal);
  signal.throwIfAborted();
  if (!result) throw Error('未收到扩展回执。若已签名，请保留原订单和浏览器资料，核对后仅重交原签名。');
  if (Object.keys(result).sort().join(',') !== 'raw,txId' || !/^[0-9a-f]{64}$/.test(result.txId) || typeof result.raw !== 'string' || !/^(?:[0-9a-f]{2}){1,16000}$/.test(result.raw))
    throw Error('扩展的备款回执不完整。请在钱包中核对原交易。');
  const receipt = await chain('extensionFund',{...fields,raw:result.raw,txId:result.txId});
  if (receipt.txId !== result.txId || receipt.status !== 'fundingPending') throw Error('提交结果待核实，请核对原交易编号，勿重复付款。');
  return receipt;
}
