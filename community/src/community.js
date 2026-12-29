import { marketCoins, maxMoney as MAX_MONEY } from './coins.js';
import { fileFingerprint, isConfirmed, peerOf } from './trade.js';
import { normalizeTag, uniqueTags } from './tag-names.js';
import { checkedSample, sampleInfo } from './sample.js';
import { resale, resaleLookup } from './rights.js';
import { validTime } from './order.js';
import { canReview, canStartReview, validReviewMarker, publicRating, productRating, validStars } from './reputation.js';

export const licenses = { use: '下载使用', train: '用于训练', resell: '转售' };
const feedbackLabels = { review:'评价', reply:'回复', statement:'来源声明' };
export function localFeedback(state, type) {
  return state.chain?.plugin === true && Object.hasOwn(feedbackLabels, type) ? feedbackLabels[type] : '';
}
export const modes = { bundle: '整包买断', perUse: '按次付费' };
export const deliveries = { key: '原始数据（付款换钥匙）', link: '开放链接', result: '最终结果' };
export function deliveryOptions(fingerprint) {
  if (fingerprint?.startsWith('link-v1:')) return fileFingerprint(fingerprint) ? { link: deliveries.link } : {};
  return { key: deliveries.key, result: deliveries.result };
}
export const canSample = (fingerprint, delivery) =>
  delivery !== 'link' && fileFingerprint(fingerprint) && !fingerprint.startsWith('link-v1:');

// 资产初筛尚无报价与授权，正式响应时再核对全部条件。
export function fitsAsset(demand, asset) {
  const options = deliveryOptions(asset.fingerprint);
  return demand.deliveries.some(type => Object.hasOwn(options, type));
}

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function text(value, label, limit = 500) {
  const s = typeof value === 'string' && value.trim();
  check(s && s.length <= limit, `请填写${label}，限 ${limit} 字`);
  return s;
}

function amount(value) {
  check(typeof value === 'string' && /^[1-9]\d*$/.test(value), '测试币金额无效，请输入大于零的金额，最多 8 位小数');
  return value;
}

function publicTags(tags = []) {
  check(Array.isArray(tags) && tags.length <= 8, '最多填写 8 个标签');
  for (const tag of tags) {
    const name = normalizeTag(tag);
    check(name && name.length <= 20 && !/[,、]/.test(name), '每个标签限 1 至 20 字，不能包含逗号或顿号');
  }
  return uniqueTags(tags);
}

function choice(values, key) {
  check(typeof key === 'string' && Object.hasOwn(values, key), '请选择有效的交易条件');
  return key;
}

function find(items, id) {
  const item = items.find(row => row.id === id);
  check(item, '记录不存在，请刷新后重试');
  return item;
}

export function demandOpen(state, demand, now = Date.now()) {
  return demand.expiresAt > now && !state.trades.some(t =>
    t.demandId === demand.id && t.buyer === demand.buyer && !['failed', 'refunded'].includes(t.status));
}

// 交易或响应一旦发生就保留原约定，撤单、退款或需求过期也不改写历史。
export function canEditListing(s, l) {
  return s.canEditListing !== false && !!l && l.seller === s.did && l.active !== false &&
    !s.offers.some(o => o.listingId === l.id) && !s.trades.some(t => t.listingId === l.id);
}

export const offchainListings = s => (s.chain?.offchainListings ?? s.offchainListings) === true;

export function canEditDemand(s, d, now = Date.now()) {
  return s.canEditDemand !== false && !!d && d.buyer === s.did && d.expiresAt > now &&
    !s.offers.some(o => o.demandId === d.id) && !s.trades.some(t => t.demandId === d.id);
}

function checkRevision(item, version = 0) {
  check((item.revision ?? 0) === version, '挂单或需求已修改，请刷新后重新确认');
}

function quoteIssue(chain, price) {
  if (chain?.minimum != null && price < BigInt(chain.minimum)) return '当前收款与退款要求成交额至少 ' + marketCoins(chain.minimum) + ' 测试币';
  if (chain?.maximum != null && price > BigInt(chain.maximum)) return '金额超出本网络或钱包允许范围';
}

export function checkQuote(chain, value) {
  if (!chain) return;
  const issue = quoteIssue(chain, BigInt(amount(value)));
  check(!issue, issue);
}

export function buyerTotal(price, chain) {
  if (!chain) return BigInt(price);
  const { lockFee, settleFee, fundingFee = '0' } = chain;
  if (![lockFee, settleFee, fundingFee].every(fee => typeof fee === 'string' && /^\d+$/.test(fee))) return null;
  return BigInt(price) + BigInt(lockFee) + BigInt(settleFee) + BigInt(fundingFee);
}

// 与 xChain SDK 的 MAX_MONEY 和 RC2 _budget 一致。chain.maximum 仅约束标价。
export function settlementRangeIssue(total, maxTotal) {
  if (total != null && total > MAX_MONEY) return '含费总额超出可结算范围';
  if (maxTotal && BigInt(amount(maxTotal)) > MAX_MONEY) return '含费上限不能超过 ' + marketCoins(MAX_MONEY) + ' 测试币';
}

// 仅限制依赖当前身份的新操作，旧单的付款和退款由各自原始权限判断。
export function identityIssue({ chain, did, identities }) {
  if (!chain) return;
  const status = chain.identityStatus ?? identities?.find(i => i.did === did)?.status;
  if (status && status !== 'active') return chain.identityNotice || '当前身份待核实，已暂停发布和新交易。';
}

export function matchIssues(demand, listing, chain, viewer = demand.buyer) {
  const issues = [];
  if (listing.active === false) issues.push('挂单已失效');
  if (!demand.deliveries.includes(listing.delivery) ||
      (listing.fingerprint && !Object.hasOwn(deliveryOptions(listing.fingerprint), listing.delivery))) issues.push('交付方式不符');
  if (chain && listing.mode && listing.mode !== 'bundle') issues.push('当前链仅支持整包交易');
  if (demand.license && listing.license !== demand.license) issues.push('授权用途不符');
  if (listing.price) {
    const price = BigInt(amount(listing.price));
    const issue = quoteIssue(chain, price);
    if (issue) issues.push(issue);
    if (price > BigInt(amount(demand.budget))) issues.push('超出预算');
    if (chain || demand.maxTotal) {
      // 备款费来自当前钱包。卖家初筛只计固定费用，买家查看或接单时按自己的钱包复核。
      const total = buyerTotal(price, chain && viewer !== demand.buyer ? { ...chain, fundingFee: '0' } : chain);
      const range = chain && settlementRangeIssue(total, demand.maxTotal);
      if (range) issues.push(range);
      else if (total == null) issues.push('费用待核实');
      else if (demand.maxTotal && total > BigInt(amount(demand.maxTotal))) issues.push('超出含费上限');
    }
  } else if (chain && demand.maxTotal) {
    // 数据评估允许先不填标价。旧需求自身的含费上限仍须有效。
    const range = settlementRangeIssue(null, demand.maxTotal);
    if (range) issues.push(range);
  }
  if (listing.seller === demand.buyer) issues.push('买卖身份相同');
  return issues;
}

export function fits(demand, listing, chain, viewer) {
  return !!listing.price && !matchIssues(demand, listing, chain, viewer).length;
}

// 响应数量、查看列表和评估只使用仍然有效且属于报价人的挂单。
export function responsesFor(state, demand, listings = new Map(state.listings.map(l => [l.id, l])), rights) {
  const responses = new Map();
  for (const offer of state.offers) {
    if (offer.demandId !== demand.id) continue;
    const l = listings.get(offer.listingId);
    if (!l || l.seller !== offer.seller || !fits(demand, l, state.chain, state.did)) continue;
    rights ??= resaleLookup(state, listings);
    if (!rights(l.fingerprint, l.seller)?.blocked) responses.set(l.id, l);
  }
  return [...responses.values()];
}

// 宿主写入时还要原子复核。摘要可在每次挂单时另行确认，重试不改动原资产。
export function hasAsset(assets, asset) {
  const found = assets.find(a => a.owner === asset.owner && a.fingerprint === asset.fingerprint);
  if (!found) return false;
  check(found.title === asset.title && found.level === asset.level &&
    JSON.stringify(found.tags ?? []) === JSON.stringify(asset.tags), '当前身份已有同指纹资产，请选择已有资产发布');
  return true;
}

// 每次操作从宿主重新读身份与公开记录。只将白名单字段交给相应模块。
export function prepare(state, input, now = Date.now()) {
  const { did, assets, listings, demands, offers, trades, reviews } = state;
  const { type } = input;
  check(did && input.actor === did, '当前身份已变化，请刷新后重试');
  const issue = identityIssue(state);
  check(!issue || ['asset', 'deliver'].includes(type), issue);
  switch (type) {
    case 'asset': {
      const { fingerprint, level } = input;
      check(fileFingerprint(fingerprint), '无效的 SHA-256 数据指纹');
      check(level === 'raw' || level === 'processed', '请选择原始或已整理数据');
      const asset = { owner: did, fingerprint, level, title: text(input.title, '数据名称', 80),
        tags: publicTags(input.tags), summary: text(input.summary, '公开摘要') };
      return hasAsset(assets, asset) ? { existing: true } : { asset };
    }
    case 'withdraw': {
      const listing = find(listings, input.listingId);
      check(offchainListings(state), '宿主未接入挂单撤销');
      check(listing.seller === did, '只能撤销自己的挂单');
      check(canEditListing(state, listing), '挂单已失效、已响应需求或已有交易，不能撤销');
      checkRevision(listing, input.listingRevision);
      return { record: { type, listingId: listing.id, seller: did } };
    }
    case 'editListing':
    case 'list': {
      const old = type === 'editListing' && find(listings, input.listingId);
      if (old) {
        check(old.seller === did, '只能修改自己的挂单');
        check(canEditListing(state, old), '挂单已失效、已响应需求或已有交易，不能修改');
        checkRevision(old, input.listingRevision);
        check(input.fingerprint === old.fingerprint, '不能替换原挂单的数据指纹');
      }
      if (state.chain) {
        check(input.mode === 'bundle', 'RC2 暂支持整包交易');
        checkQuote(state.chain, input.price);
      }
      const asset = assets.find(a => a.owner === did && a.fingerprint === input.fingerprint);
      check(asset && asset.fingerprint, '请选择当前身份的可发布资产');
      const { fingerprint, title, level } = asset;
      const rights = resale(state, fingerprint);
      check(!rights?.blocked, rights?.message);
      const tags = input.listingTags === undefined ? old?.tags ?? asset.tags ?? [] : publicTags(input.listingTags);
      const record = { type:'list', seller: did, fingerprint, tags, level,
        title: old || input.title !== undefined ? text(input.title, '挂单标题', 80) : title,
        summary: text(input.summary, '公开摘要'), price: amount(input.price),
        license: choice(licenses, input.license), mode: choice(modes, input.mode),
        delivery: choice(deliveryOptions(fingerprint), input.delivery) };
      if (old) record.replaces = old.id;
      if (input.evidence != null) {
        check(typeof input.evidence === 'string', '请填写有效的证据引用');
        if (input.evidence.trim()) record.evidence = text(input.evidence, '公开来源证据引用');
      }
      check(input.sampleUrl == null, '请从原件抽取样本，样例地址已停用');
      if (input.sample != null) {
        check(canSample(fingerprint), '仅可从有文件指纹的原件抽样');
        return { record, sample: checkedSample(input.sample) };
      }
      if (old) {
        const keep = old.sample && input.sample === undefined;
        check((old.sample && !keep) || ['title','summary','price','license','mode','delivery','evidence','tags']
          .some(key => JSON.stringify(record[key]) !== JSON.stringify(old[key])), '挂单内容没有变化');
        if (keep) return { record, context: { sample: old.sample } };
      }
      return { record };
    }
    case 'editDemand':
    case 'demand': {
      const old = type === 'editDemand' && find(demands, input.demandId);
      if (old) {
        check(old.buyer === did, '只能修改自己的需求');
        check(canEditDemand(state, old, now), '需求已截止、已收到响应或已有交易，不能修改');
        checkRevision(old, input.demandRevision);
      }
      const { expiresAt, deliveries: accepted } = input;
      checkQuote(state.chain, input.budget);
      check(Number.isSafeInteger(expiresAt) && expiresAt > now && expiresAt <= 8640000000000000, '截止时间须晚于现在');
      check(Array.isArray(accepted) && accepted.length, '至少选择一种交付方式');
      const post = { type, buyer: did, title: text(input.title, '需求标题', 80),
        summary: text(input.summary, '需求说明'), budget: amount(input.budget), expiresAt,
        deliveries: [...new Set(accepted.map(key => choice(deliveries, key)))], tags: publicTags(input.tags) };
      if (input.license != null && input.license !== '') post.license = choice(licenses, input.license);
      if (input.maxTotal != null && input.maxTotal !== '') {
        post.maxTotal = amount(input.maxTotal);
        const minimum = buyerTotal(state.chain?.minimum ?? '1', state.chain);
        check(minimum != null, '费用待核实，暂无法设置含费上限');
        const range = state.chain && settlementRangeIssue(minimum, post.maxTotal);
        check(!range, range);
        check(BigInt(post.maxTotal) >= minimum, '含费上限须至少为 ' + marketCoins(minimum) + ' 测试币');
      }
      if (old) return { post: { ...post, demandId:old.id, demandRevision:old.revision ?? 0 } };
      return { post };
    }
    case 'promote': {
      const listing = find(listings, input.listingId);
      check(listing.seller === did, '只能推广自己的挂单');
      check(listing.active !== false && listing.fingerprint, '该挂单已失效');
      const rights = resale(state, listing.fingerprint, did);
      check(!rights?.blocked, rights?.message);
      check(!(listing.promotedUntil > now), '该挂单已在推广中');
      const plan = state.promotionPlan;
      check(plan, '推广服务暂不可用');
      const { price, durationMs, requestId } = input;
      check(price === plan.price && durationMs === plan.durationMs, '推广价格或时长已变化，请刷新重新确认');
      check(typeof requestId === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(requestId), '无效的推广请求编号');
      return { promotion: { seller: did, listingId: listing.id, requestId, price, durationMs } };
    }
    case 'offer':
    case 'buy': {
      const listing = find(listings, input.listingId);
      const { id: listingId, seller, price, delivery } = listing;
      check(listing.active !== false && seller && listing.fingerprint, '该挂单已失效');
      check(amount(price) === input.price, '价格已变化，请刷新并重新确认');
      checkRevision(listing, input.listingRevision);
      checkQuote(state.chain, price);
      if (state.chain) check(listing.mode === 'bundle', 'RC2 不支持此交易方式');
      choice(deliveryOptions(listing.fingerprint), delivery);
      const rights = resale(state, listing.fingerprint, seller);
      check(!rights?.blocked, rights?.message);
      const context = {};
      if (type === 'offer' || input.demandId != null) {
        const demand = find(demands, input.demandId);
        check(demandOpen(state, demand, now), '需求已截止或已接单，请勿重复操作');
        checkRevision(demand, input.demandRevision);
        const issues = matchIssues(demand, listing, state.chain, did);
        check(!issues.length, issues.join('、'));
        const demandId = demand.id;
        const offered = offers.some(o => o.demandId === demandId && o.listingId === listingId && o.seller === seller);
        if (type === 'offer') {
          check(did === seller, '只能提交自己的挂单');
          check(!offered, '已提交过该挂单');
          return { post: { type, seller, demandId, listingId, ...(demand.revision && { demandRevision:demand.revision }) } };
        }
        check(did === demand.buyer && offered, '只能接受本人需求下的有效报价');
        context.demandId = demandId;
        if (demand.maxTotal) context.maxTotal = demand.maxTotal;
      }
      check(did !== seller, '不能购买自己的挂单');
      const total = buyerTotal(price, state.chain);
      check(total != null, '费用待核实，暂不能下单');
      const range = state.chain && settlementRangeIssue(total, context.maxTotal);
      check(!range, range);
      if (state.chain) check(!state.identities.find(i => i.did === did)?.ownerDid,
        '代理授权不能直接用于条件付款，请由主人切换至本人账户核对并签字');
      if (delivery === 'result') context.analysis = text(input.analysis, '分析请求');
      if (input.inputFingerprint != null) {
        check(delivery === 'result' && fileFingerprint(listing.fingerprint), '仅结果直传订单可提交输入文件');
        check(typeof input.inputFingerprint === 'string' && /^sha256:[a-f0-9]{64}$/.test(input.inputFingerprint), '输入文件指纹无效');
        context.inputFingerprint = input.inputFingerprint;
      }
      return { record: { type, listingId, buyer: did, seller, amount: price,
        fingerprint: listing.fingerprint, license: choice(licenses, listing.license),
        mode: choice(modes, listing.mode), delivery: choice(deliveries, delivery) }, context };
    }
    case 'deliver': {
      const trade = find(trades, input.tradeId);
      check(isConfirmed(trade) && trade.seller === did, '仅已确认成交的卖方可以交付');
      check(!trade.delivered, '该笔交易已交付');
      const { id: tradeId, txId, buyer, seller, listingId } = trade;
      const delivery = trade.delivery ?? find(listings, listingId).delivery;
      return { delivery: { tradeId, txId, listingId, seller, buyer, delivery: choice(deliveries, delivery) } };
    }
    case 'review': {
      const trade = find(trades, input.tradeId);
      check(canStartReview(trade, did), '仅已确认结清货款的交易双方可以评价，未签收时请由买家发起');
      check(!reviews.some(r => r.tradeId === trade.id && r.author === did), '已评价，不能再次提交');
      check(!trade.reviewClosed, '互评期已结束，可回复已公布的评价');
      const { score, productScore } = input;
      check(validStars(score), '评分须为 1 至 5 星');
      const record = { type, tradeId: trade.id, author: did, score, text: text(input.text, '评价') };
      if (!trade.delivered) record.unaccepted = true;
      if (Object.hasOwn(input, 'productScore')) {
        check(state.chain?.plugin && did === trade.buyer, '仅使用钱包签名的买家可以评价商品');
        check(validStars(productScore), '商品评分须为 1 至 5 星');
        record.productScore = productScore;
      }
      return { record };
    }
    case 'reply': {
      const review = find(reviews, input.reviewId);
      const trade = find(trades, review.tradeId);
      check(!Object.hasOwn(review, 'pendingUntil') && canReview(trade) && validReviewMarker(trade, review) &&
        peerOf(trade, review.author) === did, '仅结清货款的被评方可以回复，回复不代表签收');
      check(review.reply == null, localFeedback(state, type) ? '只能回复一次' : '只能公开回复一次');
      return { record: { type, reviewId: review.id, author: did, text: text(input.text, '回复') } };
    }
    case 'statement': {
      const { fingerprint } = find(listings, input.listingId);
      check(fingerprint, '缺少数据指纹');
      return { record: { type, fingerprint, author: did, text: text(input.text, '来源声明') } };
    }
    case 'retryRecord': {
      const { txId } = input;
      check(typeof txId === 'string' && /^[a-f0-9]{64}$/.test(txId) &&
        state.pendingRecords?.some(r => r.txId === txId && ['unknown', 'detached'].includes(r.status)),
        '记录不可重试，请刷新核对');
      return { record: { type, txId } };
    }
    default: throw new Error('不支持的社区操作');
  }
}

// 只返回社区使用的字段，避免宿主的存储地址、私密请求等随原对象返回。
function project(rows, fields) {
  const keys = fields.split(' ');
  return rows.map(row => Object.fromEntries(keys.filter(k => Object.hasOwn(row, k))
    .map(k => [k, Array.isArray(row[k]) ? [...row[k]] : row[k]])));
}

const paid = (order, now) => order?.status === 'paid' && Number.isSafeInteger(order.promotedUntil)
  && order.promotedUntil > now && order.promotedUntil <= 8640000000000000;

// 推广是可选的链下服务。超时、故障时降级为普通列表，不从挂单或客户端采信推广状态。
async function readPromotions(promotions) {
  if (!promotions) return;
  let timer;
  try {
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, 2000); });
    const data = await Promise.race([promotions.read(), timeout]);
    if (!Array.isArray(data?.orders)) return;
    const now = Date.now();
    const orders = new Map(data.orders.filter(o => paid(o, now)).map(o => [o.listingId, o]));
    const { price, durationMs, demo } = data.plan ?? {};
    const plan = typeof promotions.purchase === 'function' && typeof price === 'string' && /^[1-9]\d*$/.test(price)
      && Number.isSafeInteger(durationMs) && durationMs > 0 && durationMs <= 8640000000000000 - now
      ? { price, durationMs, ...(demo === true ? { demo } : {}) } : null;
    return { plan, orders };
  } catch { return; }
  finally { clearTimeout(timer); }
}

export function createCommunity({ snapshot, board, submit, importRecord, deliver, saveAsset, promotions, canEditListing = false }) {
  const inFlight = new Set();
  async function readState(includePromotions, internal = false) {
    const [s, posts, ads] = await Promise.all([snapshot(), board.read(), includePromotions && readPromotions(promotions)]);
    const metadata = 'fingerprint title summary tags level';
    const terms = 'license mode delivery';
    const listings = project(s.listings, 'id seller price active offchain evidence publishedAt revision ' + metadata + ' ' + terms);
    s.listings.forEach((l, i) => {
      const rating = productRating(l.productRating);
      if (rating) listings[i].productRating = rating;
      if (l.active === false) return;
      if (l.sample && canSample(l.fingerprint, l.delivery) && typeof board.sample === 'function' && /^[a-f0-9]{64}$/.test(l.sample.hash)) {
        try {
          listings[i].sample = sampleInfo(l.sample);
          if (internal) listings[i].sample.hash = l.sample.hash;
        } catch { /* 旧样本或损坏的元数据不展示 */ }
      }
      const order = ads?.orders?.get(l.id);
      if (order && order.seller === l.seller) listings[i].promotedUntil = order.promotedUntil;
    });
    const trades = project(s.trades, 'id listingId demandId buyer seller amount status txId height index delivered fingerprint ' +
      'network settlement blockHash lockTxId lockHeight lockBlockHash lockIndex firstClaim lastClaim firstRefund ' +
      'lockFee settleFee commission sellerNet pendingTxId ' + terms);
    s.trades.forEach((trade, i) => {
      if (!peerOf(trade, s.did)) return;
      if (validTime(trade.reviewUntil)) trades[i].reviewUntil = trade.reviewUntil;
      if (trade.reviewClosed === true) trades[i].reviewClosed = true;
      for (const k of ['termsHash', 'termsTxId', 'digest']) {
        if (typeof trade[k] === 'string' && /^[a-f0-9]{64}$/.test(trade[k])) trades[i][k] = trade[k];
      }
      if (trade.status === 'ordered' && trade.fundingPending === true) {
        trades[i].fundingPending = true;
        if (trades[i].termsTxId && Object.hasOwn(trade,'fundingHeight')) {
          const h = trade.fundingHeight;
          trades[i].fundingHeight = Number.isSafeInteger(h) && h > 0 &&
            Number.isSafeInteger(s.chain?.height) && h <= s.chain.height ? h : 0;
        }
      }
      Object.assign(trades[i], project([trade], 'accountNotice refundNotice fundingFee maxTotal issueReported cloudStatus unpaidUntil releasedAt proofPolicy')[0]);
      if (trade.buyer === s.did && trade.cloudStatus === 'sent' && Number.isSafeInteger(trade.cloudRevision)) {
        trades[i].cloudRevision = trade.cloudRevision;
      }
      if (trade.permissions) trades[i].permissions = project([trade.permissions],
        'claimant refundSigner refundDestination refundController')[0];
      if (trade.claimHistory?.length) trades[i].claimHistory = project(trade.claimHistory, 'txId lockTxId height blockHash');
      if (trade.secretExposed === true) trades[i].disclosureRisk = true;
      if (trade.delivery === 'result' && fileFingerprint(trade.fingerprint)) {
        Object.assign(trades[i], project([trade], 'analysis inputFingerprint inputReceived resultFingerprint')[0]);
      }
    });
    return {
      canEditListing, canEditDemand: typeof board.editDemand === 'function',
      did: s.did, canDeliver: typeof deliver === 'function', canSaveAsset: typeof saveAsset === 'function',
      ...(s.chain ? { chain: project([s.chain], 'height minimum maximum lockFee settleFee fundingFee commission isolated team plugin guest protocolBalance identityStatus identityNotice offchainListings')[0] }
        : { offchainListings: offchainListings(s) }),
      ...(s.pendingRecords && { pendingRecords: project(s.pendingRecords, 'txId type status') }),
      identities: project(s.identities, 'did name ownerDid status').map((identity, i) => {
        const rating = publicRating(s.identities[i], s.chain?.height);
        if (rating) identity.reputation = rating;
        return identity;
      }),
      assets: project(s.assets.filter(a => a.owner === s.did), 'owner ' + metadata),
      listings, trades,
      ...(ads?.plan && { promotionPlan: ads.plan }),
      reviews: s.chain?.guest ? [] : project(s.reviews.filter(r => !Object.hasOwn(r, 'pendingUntil')
        || r.author === s.did && validTime(r.pendingUntil)),
        'id tradeId author score productScore text reply offchain replyOffchain replyId pendingUntil unaccepted'),
      statements: project(s.statements, 'id fingerprint author text offchain'),
      demands: project(posts.demands, 'id buyer title summary budget maxTotal license publishedAt expiresAt deliveries tags revision'),
      offers: project(posts.offers, 'demandId listingId seller'),
    };
  }
  const read = (includePromotions = true) => readState(includePromotions);
  async function readSample(listingId) {
    const l = find((await snapshot()).listings, listingId);
    check(l.active !== false && canSample(l.fingerprint, l.delivery) && l.sample && /^[a-f0-9]{64}$/.test(l.sample.hash), '挂单没有可查看的样本');
    return checkedSample({ ...l.sample, text: await board.sample(l.sample.hash) });
  }
  async function execute(input) {
    const importing = Object.hasOwn(input, 'importTxId');
    if (importing) {
      check(input.type === 'list' && !Object.hasOwn(input, 'replaces') && !Object.hasOwn(input, 'listingId') &&
        typeof input.importTxId === 'string' && /^[0-9a-f]{64}$/.test(input.importTxId), '外部交易编号仅用于导入新挂单');
      check(typeof importRecord === 'function', '宿主未接入外部挂单导入');
    }
    const state = await readState(input.type === 'promote', true);
    const { post, record, context, sample, delivery, asset, existing, promotion } = prepare(state, input);
    if (existing) return { status: 'saved' };
    if (post) {
      if (post.type === 'editDemand') await board.editDemand(post);
      else await board.post(post);
      return { status: 'saved' };
    }
    const target = promotion?.listingId ?? asset?.fingerprint ?? delivery?.tradeId ?? context?.demandId ??
      record.replaces ?? record.listingId ?? record.tradeId ?? record.reviewId ?? record.fingerprint ?? record.txId;
    const key = JSON.stringify([input.actor, input.type, target]);
    check(!inFlight.has(key), '正在提交，请勿重复操作');
    inFlight.add(key);
    try {
      if (promotion) {
        // 宿主须原子复核挂单和计费方案，按请求编号幂等扣费并保存已付记录。
        const receipt = await promotions.purchase(promotion);
        if (receipt?.status === 'pending') return { status: 'pending' };
        check(paid(receipt, Date.now()) && Object.keys(promotion).every(k => receipt[k] === promotion[k]),
          '推广付款未确认，请刷新核对');
        return { status: 'promoted', promotedUntil: receipt.promotedUntil };
      }
      if (asset) {
        check(typeof saveAsset === 'function', '宿主未接入数据资产保存功能');
        await saveAsset(asset);
        return { status: 'saved' };
      }
      if (delivery) {
        check(typeof deliver === 'function', '宿主未接入交付通道');
        const result = await deliver(delivery);
        check(result?.status === 'delivered', '交付尚未确认，请刷新核对');
        return { status: 'delivered' };
      }
      // 仅 record 是协议意图。样本正文不进链、交易订单或日常快照。
      let extra = context;
      if (sample) {
        check(typeof board.saveSample === 'function' && typeof board.sample === 'function', '社区尚未接入样本存储');
        const { text, ...info } = sample;
        extra = { sample: { ...info, hash: await board.saveSample(text) } };
      }
      const receipt = importing ? await importRecord(record, extra, input.importTxId) : await submit(record, extra);
      if (importing) check(receipt?.status === 'confirmed' && receipt.txId === input.importTxId, '导入凭证与已确认交易不符');
      if (record.type === 'withdraw') {
        check(receipt?.status === 'withdrawn' && receipt.listingId === record.listingId, '撤销结果不符，请刷新核对');
        return { status:'withdrawn', listingId:record.listingId };
      }
      if (localFeedback(state, record.type)) {
        check(receipt?.status === 'saved' && typeof receipt.recordId === 'string' &&
          /^[a-f0-9]{64}$/.test(receipt.recordId) && receipt.txId == null, '链下记录凭证无效，请刷新核对');
        return { status:'saved', recordId:receipt.recordId };
      }
      if (!importing && record.type === 'list' && receipt?.status === 'saved') {
        if (record.replaces && !offchainListings(state)) return { status:'saved' };
        const { listingId } = receipt;
        check(typeof listingId === 'string' && (/^[a-f0-9]{64}$/.test(listingId) ||
          (!state.chain && listingId === record.replaces)), '挂单编号无效，请刷新核对');
        return { status:'saved', listingId };
      }
      check(['pending', 'confirmed', 'approvalRequired'].includes(receipt?.status) ||
        (input.type === 'buy' && receipt?.status === 'ordered'), '提交状态未知，请刷新核对');
      check(receipt.status !== 'confirmed' || (typeof receipt.txId === 'string' && receipt.txId.trim()), '缺少确认凭证，请刷新核对');
      return { status: receipt.status, ...(receipt.txId && { txId: receipt.txId }),
        ...(receipt.status === 'ordered' && typeof receipt.orderId === 'string' && { orderId: receipt.orderId }) };
    } finally {
      inFlight.delete(key);
    }
  }
  return { read, execute, readSample };
}
