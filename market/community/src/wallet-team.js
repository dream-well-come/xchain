// 与团队 SDK address.py、v1.2.0 扩展的 CashAddr 编码一致。服务端另核对市场地址归属。
import { settlementRangeIssue } from './community.js';
import { parseCoins } from './coins.js';

const digits = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const generators = [0x98f2bc8e61n, 0x79b76d99e2n, 0xf33e5fb3c4n, 0xae2eabe2a8n, 0x1e4f43e470n];
const id = v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const valid = v => typeof v === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(v) && !settlementRangeIssue(BigInt(v));
export const purposes = Object.freeze({ send:'转账', registration:'身份登记备款', publish:'链上发布备款', lock:'订单备款' });

export function addressType(value) {
  if (typeof value !== 'string' || !/^xctesttwo:[a-z0-9]{61}$/.test(value)) return;
  const data = Array.from(value.slice(10), c => digits.indexOf(c));
  if (data.includes(-1) || (data[52] & 1)) return;
  let sum = 1n;
  for (const n of [...Array.from('xctesttwo', c => c.charCodeAt(0) & 31), 0, ...data]) {
    const high = Number(sum >> 35n);
    sum = ((sum & 0x07ffffffffn) << 5n) ^ BigInt(n);
    generators.forEach((generator, bit) => { if (high & (1 << bit)) sum ^= generator; });
  }
  if (sum !== 1n) return;
  const version = (data[0] << 3) | (data[1] >> 2);
  if (version === 35) return 'P2PQH';
  if (version === 11) return 'P2SH32';
}

export function checkBalance(wallet) {
  if (wallet?.mode !== 'team' || wallet.network !== 'xctest2' || wallet.connected !== true ||
      !id(wallet.did) || !Array.isArray(wallet.history) || !Array.isArray(wallet.unresolved) ||
      typeof wallet.name !== 'string' || !wallet.name.trim() || !Number.isSafeInteger(wallet.height) ||
      wallet.height < 0 ||
      addressType(wallet.address) !== 'P2PQH' || addressType(wallet.marketAddress) !== 'P2SH32' ||
      ![wallet.ordinary,wallet.market,wallet.available,wallet.reserved,wallet.pending].every(valid) ||
      BigInt(wallet.ordinary) + BigInt(wallet.market) !== BigInt(wallet.available) ||
      settlementRangeIssue(BigInt(wallet.available) + BigInt(wallet.reserved) + BigInt(wallet.pending))) {
    throw Error('团队钱包身份、网络或金额未通过核对');
  }
  const entries = new Set();
  for (const t of wallet.history) {
    if (!id(t.txId) || entries.has(t.txId) || typeof t.amount !== 'string' || t.amount === '-0' ||
        !valid(t.amount.replace(/^-/,'')) ||
        (t.height === null ? t.confirmations !== 0 :
          !Number.isSafeInteger(t.height) || t.height < 0 || t.height > wallet.height ||
          t.confirmations !== wallet.height - t.height + 1)) throw Error('钱包交易记录待核实');
    entries.add(t.txId);
  }
  for (const t of wallet.unresolved) {
    if (!id(t.txId) || entries.has(t.txId) || !Object.hasOwn(purposes, t.purpose)) throw Error('待核对的交易记录异常');
    entries.add(t.txId);
  }
  return wallet;
}

export function checkTeam(wallet, state) {
  checkBalance(wallet);
  if (state?.chain?.team !== true || state.chain.isolated !== false || state.did !== wallet.did ||
      !state.identities.some(i => i.did === wallet.did && i.name === wallet.name) ||
      state.chain.height !== wallet.height || !Array.isArray(state.listings) || !Array.isArray(state.trades)) {
    throw Error('社区身份或链上状态发生变化');
  }
  return wallet;
}

export function transferRequest(wallet, to, input) {
  if (wallet?.mode !== 'team' || !wallet.connected) throw Error('请先核实团队钱包状态');
  const candidate = to.trim();
  const address = candidate.toLowerCase();
  if ((candidate !== address && candidate !== candidate.toUpperCase()) || !addressType(address)) {
    throw Error('请核对完整的 xctesttwo 收款地址、大小写和校验码');
  }
  if ([wallet.address,wallet.marketAddress].includes(address)) throw Error('请使用其他账户的收款地址');
  const amount = parseCoins(input);
  if (BigInt(amount) > BigInt(wallet.available)) throw Error('可用余额不足，请核对金额及手续费');
  return Object.freeze({ address, amount, did:wallet.did });
}

export function checkTransfer(quote, request, wallet) {
  if (!quote || request.did !== wallet.did || request.address !== quote.address || request.amount !== quote.amount ||
      !id(quote.quoteId) || ![quote.amount, quote.fee, quote.total, quote.change].every(valid) || quote.fee === '0' ||
      BigInt(quote.amount) + BigInt(quote.fee) !== BigInt(quote.total) ||
      BigInt(quote.total) + BigInt(quote.change) > BigInt(wallet.available)) {
    throw Error('转账报价与当前账户或金额不一致，请重新核对');
  }
  return Object.freeze({ ...request, quoteId:quote.quoteId });
}

export function checkReceipt(receipt, original) {
  if (!receipt || !id(receipt.txId) || (original && original !== receipt.txId) ||
      !['pending','confirmed','unknown','conflict'].includes(receipt.status)) throw Error('请刷新钱包核对原交易，勿重复付款');
  return receipt;
}
