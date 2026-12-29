import { disclosed, fileFingerprint, isConfirmed, nonblank, peerOf } from './trade.js';
import { fingerprintOf } from './fingerprint.js';
import { datasetMembers } from './dataset-members.js';

// 一笔明确转售许可即可放行，条款不明的记录不能覆盖已核实的限制。
const uncertain = Object.freeze({ blocked: false, message: '同指纹购买记录的条款不完整或有冲突，无法确认转售许可，请核对授权。' });
const unsigned = Object.freeze({ blocked: false, message: '同指纹订单已结清但未签收，转售授权待核验。请先核对来源和许可。' });
const suspended = Object.freeze({ blocked: true, message: '同指纹订单曾结清或开包材料可能已公开，转售授权待核实，暂不能转售。' });
const restricted = Object.freeze({ blocked: true, message: '同指纹数据已购入并交付，仅获使用或训练许可，未获转售许可，不能上架或交易。' });
const permitted = Object.freeze({ blocked: false, message: '同指纹数据有已交付的购买记录，含转售许可。许可不证明原创或所有权。' });

// 每份快照只需扫描一次。同指纹挂单或自称原作者均不能证明权属。
export function resaleLookup(state, listings = new Map((state.listings ?? []).map(l => [l.id, l])), ownKinds) {
  const owners = new Map((state.identities ?? []).filter(i => nonblank(i.ownerDid)).map(i => [i.did, i.ownerDid]));
  const owner = id => owners.get(id) ?? id;
  const key = (fingerprint, did) => JSON.stringify([fingerprint, owner(did)]);
  const records = new Map();
  for (const trade of state.trades ?? []) {
    const confirmed = isConfirmed(trade);
    if ((!confirmed && !disclosed(trade)) || !peerOf(trade, trade.buyer) || owner(trade.seller) === owner(trade.buyer)) continue;
    const listing = listings.get(trade.listingId);
    if (listing && listing.seller !== trade.seller) continue;
    // 挂单可已下架。若已移出索引，完整成交记录仍有独立的指纹和条款。
    const fingerprint = trade.fingerprint ?? listing?.fingerprint;
    const { license = listing?.license, delivery = listing?.delivery } = trade;
    if (!nonblank(fingerprint) || delivery === 'result') continue;
    const id = key(fingerprint, trade.buyer);
    if (trade.delivered !== true && trade.network !== 'xctest2') {
      if (['key', 'link'].includes(delivery) && !records.has(id)) records.set(id, unsigned);
      continue;
    }
    if (ownKinds && owner(trade.buyer) === owner(state.did) && fileFingerprint(fingerprint) && !fingerprint.startsWith('link-v1:')) {
      ownKinds.add(fingerprint.split(':')[0]);
    }
    if (records.get(id) === permitted) continue;
    if (!confirmed || trade.delivered !== true) {
      if (!records.get(id)?.blocked) records.set(id, suspended);
      continue;
    }
    if (!['key', 'link'].includes(delivery) || !['use', 'train', 'resell'].includes(license) ||
        (listing && ['fingerprint', 'license', 'delivery', 'mode'].some(k =>
          trade[k] !== undefined && listing[k] !== undefined && trade[k] !== listing[k]))) {
      if (!records.get(id)?.blocked) records.set(id, trade.network === 'xctest2' ? suspended : uncertain);
    } else records.set(id, license === 'resell' ? permitted : restricted);
  }
  return (fingerprint, did = state.did) => records.get(key(fingerprint, did)) ?? null;
}

export function resale(state, fingerprint, did = state.did) {
  return resaleLookup(state)(fingerprint, did);
}

// 仅供本机导入时核对授权。不改变待发布资产的指纹，也不依据文件名、相似度判断。
export function purchasedFileLookup(state) {
  const kinds = new Set();
  const lookup = resaleLookup(state, undefined, kinds);
  return async (file, fingerprint, signal) => {
    const direct = lookup(fingerprint);
    if (fingerprint.startsWith('link-v1:')) return direct ? fingerprint : null;
    // 下载保护层不会改变原件授权。即使外层改名，也核对其中单件原始字节的购买记录。
    if (kinds.size && file instanceof Blob && file.size > 100 &&
        await file.slice(30,53).text() === 'XCHAIN-PROTECTED-v1.txt') {
      const members = datasetMembers(file, signal);
      const note = (await members.next()).value;
      const raw = (await members.next()).value;
      if (note?.name === 'XCHAIN-PROTECTED-v1.txt' && raw?.name === 'original.bin' && (await members.next()).done) {
        for (const kind of kinds) {
          const inner = await fingerprintOf(raw, kind, signal);
          if (lookup(inner)?.blocked) return inner;
        }
      }
    }
    if (direct === permitted || direct?.blocked) return fingerprint;
    let match = direct ? fingerprint : null;
    for (const kind of kinds) {
      if (fingerprint.startsWith(kind + ':')) continue;
      const alternate = await fingerprintOf(file, kind, signal);
      const rights = lookup(alternate);
      if (rights === permitted) return alternate;
      if (rights?.blocked || (rights && !match)) match = alternate;
    }
    return match;
  };
}
