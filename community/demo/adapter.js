import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileFingerprint, isTransferable } from '../src/trade.js';
import { createCommunity, hasAsset } from '../src/community.js';
import { createBoard } from '../src/board.js';
import { fixtures } from './fixtures.js';
import { demoPromotions } from './promotions.js';

// 本地演示专用。所有身份与回执都是样例，重启即重置。
export function createDemo(seed = fixtures()) {
  const db = new DatabaseSync(':memory:');
  const board = createBoard(db);
  const { identities, assets, listings, trades, reviews, statements, demands, offers = [] } = seed;
  const promotions = demoPromotions(listings);
  const locks = new Map();
  let writes = Promise.resolve();
  for (const { id, ...d } of demands.toReversed()) {
    db.prepare('INSERT INTO demands VALUES (?, ?)').run(id, JSON.stringify(d));
  }
  for (const offer of offers.toReversed()) board.post({ ...offer, type: 'offer' });
  let height = 13000;
  for (const row of [...listings, ...trades, ...reviews, ...statements]) {
    if (/^demo-\d+$/.test(row.id)) height = Math.max(height, Number(row.id.slice(5)));
  }
  function saveAsset(metadata) {
    if (!hasAsset(assets, metadata)) assets.push(metadata);
  }
  function submit({ type, ...data }, context) {
    if (type === 'withdraw') {
      const i = listings.findIndex(l => l.id === data.listingId);
      if (i < 0) throw new Error('挂单已失效');
      listings.splice(i, 1);
      return { status:'withdrawn', listingId:data.listingId };
    }
    if (type === 'list') {
      const { replaces, ...fields } = data;
      const id = replaces ?? randomBytes(32).toString('hex');
      const listing = { ...fields, id, offchain:true, sample:context?.sample };
      if (replaces) {
        const i = listings.findIndex(l => l.id === replaces);
        const old = listings[i];
        listings[i] = { ...listing, publishedAt:old.publishedAt, revision:(old.revision ?? 0) + 1 };
      } else listings.unshift({ ...listing, publishedAt: Date.now() });
      return { status:'saved', listingId:id };
    }
    const id = 'demo-' + ++height;
    const txId = 'demo-tx-' + height;
    switch (type) {
      case 'buy': {
        const local = fileFingerprint(data.fingerprint);
        if (local && trades.some(t => t.buyer === data.buyer && t.listingId === data.listingId &&
            ['ordered','locked'].includes(t.status))) throw new Error('同一挂单已有订单，请查看我的交易');
        const order = local ? 'demo-order-' + randomUUID() : txId;
        const status = local ? 'ordered' : 'confirmed';
        trades.unshift({ id, txId: order, height, index: 0, status, delivered: false,
          demandId: context.demandId, ...(data.delivery === 'result' && { analysis:context.analysis, inputFingerprint:context.inputFingerprint }), ...data });
        return { status, txId: order, ...(local && { orderId: id }) };
      }
      case 'review': reviews.unshift({ id, ...data }); break;
      case 'reply': reviews.find(r => r.id === data.reviewId).reply = data.text; break;
      case 'statement': statements.unshift({ id, ...data }); break;
      default: throw new Error('未知演示操作');
    }
    return { status: 'confirmed', txId };
  }
  function deliver({ tradeId }) {
    const trade = trades.find(t => t.id === tradeId);
    if (fileFingerprint(trade.fingerprint)) throw new Error('请完成双方加密传输与签收');
    if (trade.delivered) throw new Error('该笔交易已交付');
    trade.delivered = true;
    return { status: 'delivered' };
  }
  // 仅模拟锁定与结算。收据随机数在密钥包内发送，信令端不接触文件或解密密钥。
  function transfer(did, { tradeId, txId, fingerprint, action, digest, proof, inputFingerprint, resultFingerprint }) {
    const t = trades.find(t => t.id === tradeId);
    if (!isTransferable(t) || t.txId !== txId || t.delivered ||
        t.fingerprint !== fingerprint || !fileFingerprint(fingerprint)) throw new Error('订单已变化，请刷新核对');
    const hex = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
    const lock = locks.get(txId);
    if (did === t.seller && t.delivery === 'result' && t.status === 'ordered') {
      if (action === 'inputReceived' && !t.resultFingerprint && inputFingerprint && inputFingerprint === t.inputFingerprint) {
        t.inputReceived = true;
        return { status:t.status, inputReceived:true };
      }
      if (action === 'prepareResult' && (!t.inputFingerprint || t.inputReceived) &&
          /^sha256:[a-f0-9]{64}$/.test(resultFingerprint) && resultFingerprint !== t.fingerprint && (!t.resultFingerprint || resultFingerprint === t.resultFingerprint)) {
        t.resultFingerprint = resultFingerprint;
        return { status:t.status, resultFingerprint };
      }
    }
    if ((did === t.buyer || did === t.seller) && action === 'cancel' && t.status === 'ordered') {
      t.status = 'failed';
    } else if (t.delivery === 'result' && !t.resultFingerprint) {
      throw new Error('卖家尚未准备结果');
    } else if (did === t.buyer && action === 'lock' && hex(digest) && ['ordered', 'locked'].includes(t.status)) {
      if (!lock || (!lock.proof && lock.digest !== digest)) locks.set(txId, { digest });
      else if (lock.digest !== digest) throw new Error('本单已经发出钥匙，请在原设备重试');
      t.status = 'locked';
    } else if (t.status === 'locked' && lock && lock.digest === digest && hex(proof)) {
      if (did === t.seller && action === 'release') lock.proof = proof;
      else if (did === t.buyer && action === 'accept' && lock.proof === createHash('sha256').update(proof).digest('hex')) {
        t.status = 'confirmed';
        t.delivered = true;
        locks.delete(txId);
      } else throw new Error('签收凭据无效或身份不符');
    } else throw new Error('交易状态或身份不允许此操作');
    return { status: t.status, delivered: t.delivered };
  }
  return {
    transfer,
    forUser(did = identities[0].did) {
      if (!identities.some(i => i.did === did)) throw new Error('未知演示身份');
      const snapshot = () => ({ did, identities, listings, trades, reviews, statements, offchainListings:true,
        assets: assets.filter(a => a.owner === did) });
      const service = createCommunity({ snapshot, board, submit, deliver, saveAsset, promotions, canEditListing:true });
      // 跨身份串行复核与写入，避免修改与另一个浏览器的响应或下单同时成功。
      return { ...service, chainStatus: () => ({ mode: 'demo', height: null }), execute(input) {
        if (!['list','editListing','withdraw','editDemand','offer','buy','promote'].includes(input.type)) return service.execute(input);
        const result = writes.then(() => service.execute(input));
        writes = result.catch(() => {});
        return result;
      } };
    },
    close: () => db.close(),
  };
}
