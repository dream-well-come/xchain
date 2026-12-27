import { buyerTotal, checkQuote, settlementRangeIssue } from './community.js';
import { peerOf, isConfirmed, isRefunded } from './trade.js';

const canonical = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(value);
export { coins } from './coins.js';

export function quote(price, chain) {
  if (!(chain?.isolated || chain?.team === true) || ![chain.lockFee,chain.settleFee,chain.fundingFee,chain.commission,chain.minimum,chain.maximum].every(canonical)) {
    throw Error('费用待核实，请先刷新钱包');
  }
  if (!canonical(price) || price === '0') throw Error('请输入大于零的测试币金额，最多 8 位小数');
  checkQuote(chain, price);
  const total = buyerTotal(price, chain);
  const issue = settlementRangeIssue(total);
  if (issue) throw Error(issue);
  if (BigInt(chain.commission) > BigInt(price)) throw Error('佣金待核实');
  return { total:String(total), net:String(BigInt(price)-BigInt(chain.commission)) };
}

// 两次独立只读请求可能跨块或跨身份。拒绝拼接这样的快照。
export function checkWallet(wallet, state, selected) {
  if (wallet?.mode !== 'isolated' || state?.chain?.team || !state?.chain?.isolated || state.did !== wallet.did ||
      (selected && selected !== wallet.did) || !/^[0-9a-f]{64}$/.test(wallet.did) ||
      !/^xctesttwo:[a-z0-9]{61}$/.test(wallet.address) || !canonical(wallet.available) || !canonical(wallet.reserved) ||
      settlementRangeIssue(BigInt(wallet.available) + BigInt(wallet.reserved)) ||
      !Number.isSafeInteger(wallet.height) || wallet.height < 0 || state.chain.height !== wallet.height ||
      !state.identities.some(i => i.did === state.did) || !Array.isArray(state.trades) || !Array.isArray(state.listings)) {
    throw Error('账户或区块状态已变化');
  }
  return wallet;
}

const labels = { ordered:'待付款', pending:'锁款待确认', locked:'已锁款', claimPending:'领取待确认', refundable:'可申请退款',
  refundPending:'退款待确认', expired:'锁款已过期', detached:'已撤块', failed:'已取消' };
export function orderRows(state, side) {
  const listings = new Map(state.listings.map(l => [l.id,l.title]));
  const rows = [];
  for (const t of state.trades) {
    if (!t.id || !peerOf(t, state.did) || t.network !== 'xctest2' || !canonical(t.amount) || t.amount === '0') continue;
    const kind = t.buyer === state.did ? 'buy' : 'sell';
    if (side !== 'all' && side !== kind) continue;
    const status = isConfirmed(t) ? '已结清' : isRefunded(t) ? '已退款' :
      t.status === 'ordered' && t.fundingPending ?
        (t.termsTxId ? '存证备款已提交 · 尚未锁款' : '普通备款已提交 · 尚未锁款') :
      Object.hasOwn(labels,t.status) ? labels[t.status] : '待核实';
    rows.push({kind, status, title:listings.get(t.listingId) || '历史挂单', amount:t.amount});
  }
  return rows;
}
