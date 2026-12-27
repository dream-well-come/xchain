export const nonblank = value => typeof value === 'string' && value.trim().length > 0;
const position = value => Number.isSafeInteger(value) && value >= 0;

export function peerOf(trade, did) {
  if (!nonblank(trade?.buyer) || !nonblank(trade.seller) || trade.buyer === trade.seller) return;
  if (did === trade.buyer) return trade.seller;
  if (did === trade.seller) return trade.buyer;
}

function hasSettlement(trade) {
  return trade.txId !== trade.lockTxId &&
    [trade.txId, trade.lockTxId, trade.blockHash, trade.lockBlockHash].every(hash) &&
    [trade.lockHeight, trade.lockIndex, trade.index, trade.height].every(n => position(n) && n > 0);
}

export function isConfirmed(trade) {
  if (trade?.status !== 'confirmed' || !isTransferable(trade)) return false;
  if (trade.network !== 'xctest2') return true;
  return trade.settlement === 'claimed' && hasSettlement(trade) &&
    trade.height >= trade.lockHeight + 6 && trade.height <= trade.lockHeight + 36;
}

export function isRefunded(trade) {
  return trade?.network === 'xctest2' && trade.status === 'refunded' && trade.settlement === 'refunded' &&
    hasSettlement(trade) && trade.height >= trade.lockHeight + 37;
}

// 区块回滚不会收回已经公开的开包材料，也不会清除买家设备上的副本。
export function disclosed(trade) {
  return trade.network === 'xctest2' && (trade.disclosureRisk === true || trade.secretExposed === true ||
    trade.claimHistory?.length > 0 || trade.delivered === true);
}

const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const fileFingerprint = value => typeof value === 'string' && /^(sha256|dataset-v1|stream-v1|link-v1):[0-9a-f]{64}$/.test(value);

export function isTransferable(trade) {
  if (!nonblank(trade?.id) || !peerOf(trade, trade.buyer) ||
      typeof trade.amount !== 'string' || !/^[1-9]\d*$/.test(trade.amount)) return false;
  if (trade.network === 'xctest2') return trade.delivered === true ||
    ['ordered', 'expired', 'refundable', 'confirmed'].includes(trade.status);
  return ['ordered', 'locked', 'confirmed'].includes(trade.status) && nonblank(trade.txId)
    && position(trade.height) && position(trade.index);
}
