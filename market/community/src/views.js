import { mindPackLink } from './mindpack-entry.js';
import { coinText, walletBalanceText } from './coins.js';
import { esc, icon, action, dataTitle, nameOf, money, stars, when, modelSelect } from './ui.js';
import { licenses, modes, deliveries, responsesFor, fitsAsset, canSample, canEditListing, canEditDemand, identityIssue, offchainListings, settlementRangeIssue } from './community.js';
import { available, paginate, tagStats } from './tags.js';
import { peerOf, isConfirmed, reputation, canReview } from './reputation.js';
import { match } from './match.js';
import { orderRows, promoted, validTime } from './order.js';
import { disclosed, fileFingerprint, isTransferable } from './trade.js';
import { automaticOrder, pendingSales } from './transfer.js';
import { resaleLookup } from './rights.js';

const titles = { plaza: '数据广场', demands: '需求广场', trades: '我的交易' };

// 单独更新角标，避免打断搜索或正在编辑的内容。
export function showNotices(page, tab, counts) {
  function badge(button, count, demand) {
    const current = button.querySelector('.notice-count');
    if (!count && !current) return;
    if (!count) {
      current.remove();
      button.removeAttribute('aria-description');
      button.removeAttribute('title');
      return;
    }
    const description = count + (demand ? ' 条新响应' : ' 笔交易有更新');
    if (current && button.title === description) return;
    button.title = description;
    button.setAttribute('aria-description', button.title);
    const mark = current ?? document.createElement('span');
    mark.className = 'notice-count';
    mark.setAttribute('aria-hidden', 'true');
    mark.textContent = count > 99 ? '99+' : count;
    if (!current) button.append(mark);
  }
  for (const button of page.querySelectorAll('nav [data-action=tab]')) {
    const { id } = button.dataset;
    badge(button, counts[id], id === 'demands');
  }
  const mine = page.querySelector('[data-action=owner][data-id=mine]');
  if (mine) badge(mine, counts[tab], tab === 'demands');
  for (const button of page.querySelectorAll('.grid [data-action=respond]')) {
    badge(button, counts.byDemand.get(button.dataset.id), true);
  }
  for (const button of page.querySelectorAll('.trade [data-action=trade]')) {
    badge(button, counts.unreadOrders.has(button.dataset.id) ? 1 : 0);
  }
  for (const button of page.querySelectorAll('.grid [data-sale]')) {
    const count = counts.byListing.get(button.dataset.sale);
    button.hidden = !count;
    badge(button, count);
  }
}

function header(s, tab, demo) {
  const profile = s.identities.find(i => i.did === s.did);
  const switching = demo && !s.chain?.plugin && (!s.chain || s.chain.isolated === true);
  const network = s.chain
    ? `<small title="xctest2 · 仅限测试币">${s.chain.isolated ? '隔离测试链' : s.chain.team ? '团队测试链' : 'xctest2'} #${esc(s.chain.height)}</small>`
    : demo ? '<small title="使用样例记录，不连接真实公链">本地演示</small>' : '';
  const tabs = Object.entries(titles);
  const brand = s.workspace ? '数据市场' : 'DataSovereign';
  const wallet = s.chain?.plugin
    ? `<button class="soft" data-wallet-connect title="xChain Wallet · ${s.chain.team ? '团队测试链' : '本机隔离链'}">${s.chain.guest ? '连接钱包' :
      `<span data-wallet-did title="${esc(s.did)}">DID ${esc(s.did.slice(0,8))}…${esc(s.did.slice(-6))}</span>
       <span class="protocol-balance" data-wallet-balance>${walletBalanceText(s.chain)}</span>`}</button>` : '';
  return `<header><div class="wrap row">
    <div class="market-title"><div class="brand"><span></span>${brand}</div>${s.workspace ? mindPackLink() : ''}</div>
    <nav>${tabs.map(([key, label]) => action('tab', key, icon(key) + label, tab === key ? 'active' : '')).join('')}</nav>
    <div class="row session">${network}${wallet}
    ${s.canChat ? '<button type="button" data-chat-inbox class="refresh" title="私聊与邀请" aria-label="私聊与邀请">' + icon('text') + '</button>' : ''}
    ${action('refresh', '', icon('refresh') + '<span class="sr">刷新记录</span>', 'refresh')}
    ${wallet ? '' : action('reputation', s.did, `<b class="avatar">${esc((profile?.name || s.did).slice(0, 1).toUpperCase())}</b><span>${nameOf(s, s.did)}</span>`, 'account')}
    ${switching ? `<label class="switch">${icon('down')}<select aria-label="${s.chain ? '切换测试身份' : '切换演示身份'}">${s.identities.map(i =>
      `<option value="${esc(i.did)}" ${i.did === s.did ? 'selected' : ''}>${esc(i.name)}</option>`).join('')}</select></label>` : ''}
    </div></div></header>`;
}

export function chatButton(s, peer) {
  return s.canChat && peer && peer !== s.did
    ? `<button type="button" class="link" data-chat-peer="${esc(peer)}" title="发起点对点私聊">${icon('text')}私聊</button>` : '';
}

function profileLink(s, did) {
  const { score, counterparties } = reputation(did, s.trades, s.reviews);
  return action('reputation', did, `<b>${nameOf(s, did)}</b><span class="rating">★</span>${score ? score.toFixed(2) : '暂无评分'}
    <small>${counterparties} 位交易对手</small>${icon('arrow')}`, 'seller');
}

export function sampleButton(item, details = false) {
  if (!item.sample || item.active === false || !canSample(item.fingerprint, item.delivery)) return '';
  const button = action('sample', item.id, '查看样本 · ' + esc(item.sample.rate) + '%', 'link sample-button');
  return details ? `<div class="pair"><small>公开样本</small>${button}</div>` : button;
}

const pictures = new Map([['零售', 'retail'], ['文本', 'text'], ['客流', 'flow'], ['报告', 'report'], ['流式', 'stream'], ['图像', 'photo']]);

// 历史需求保留原金额和响应记录，给双方说明还能做什么。
export function demandBudgetNotice(s, demand) {
  if (!s.chain || !demand.maxTotal) return '';
  const issue = settlementRangeIssue(null, demand.maxTotal);
  if (!issue) return '';
  const next = demand.buyer !== s.did ? '暂不能响应这条需求。'
    : canEditDemand(s, demand) ? '请修改需求，调低或清空含费上限。' : '原需求无法修改，请调整含费上限后重新发布。';
  return `<div class="notice">${esc(issue)}。${next}</div>`;
}

function card(s, item, demand, score, responses, analysis, now, canPromote) {
  const { id, title, summary, seller, buyer, price, budget } = item;
  const tags = item.tags ?? [];
  const own = s.did === (demand ? buyer : seller);
  const badge = own ? `<span class="owner-badge">我的${demand ? '需求' : '挂单'}</span>` : '';
  const ad = !demand && promoted(item, now);
  const published = validTime(item.publishedAt)
    ? `<time datetime="${new Date(item.publishedAt).toISOString()}">${when(item.publishedAt)} 发布</time>` : '发布时间未知';
  const picture = pictures.get(tags[0]) || (demand ? 'demands' : 'data');
  const tag = demand || !item.level ? '' : `<span class="level ${item.level === 'raw' ? 'raw' : ''}">${item.level === 'raw' ? '原始数据' : '已整理'}</span>`;
  const local = !demand && s.canTransfer && fileFingerprint(item.fingerprint);
  const availability = own || item.online == null ? '双方需在线' : item.online ? '卖家设备近期在线' : '待卖家上线';
  const terms = demand ? [item.deliveries.map(d => deliveries[d]).join(' / '), licenses[item.license],
    item.maxTotal && '含费上限 ' + money(item.maxTotal,s.chain)].filter(Boolean).join('<i></i>')
    : `${licenses[item.license]}<i></i>${local ? (item.delivery === 'key' ? '本地直传' : deliveries[item.delivery]) + ' · ' + availability : deliveries[item.delivery]}`;
  const sellerAction = canPromote && !ad ? action('promote', id, '付费推广', 'soft') : '';
  let edit = '';
  const writable = !identityIssue(s);
  if (writable && own && (demand ? s.canEditDemand : s.canEditListing) !== false) {
    if (demand) edit = canEditDemand(s, item) ? action('editDemand', id, '修改需求') : '已有响应或交易，不能修改';
    else edit = canEditListing(s, item) ? action('editListing', id, '修改挂单') +
      (offchainListings(s) ? action('withdraw', id, '撤销挂单') : '')
      : '已响应需求或发起交易，不能修改' + (offchainListings(s) ? '或撤销' : '');
  }
  let actions = '';
  const warning = demand ? demandBudgetNotice(s, item) : '';
  if (demand && !warning && (writable || own)) actions += action('respond', id,
    own ? `查看响应 (${responses.length})` : responses.some(l => l.seller === s.did) ? '已响应' : '响应需求', 'soft');
  if (!demand && writable) actions += own ? sellerAction : action('buy', id, '发起交易', 'soft');
  return `<article class="card">
    <div class="row title"><div class="tile ${picture}">${icon(picture)}</div>
      <div>${demand ? `<h3 class="name">${esc(title)}</h3>` : `<h3>${dataTitle(item)}</h3>`}
      <div class="tags">${badge}${ad ? '<span class="promoted" title="付费推广，仅在综合排序中优先展示">推广</span>' : ''}${tag}${tags.map(t => `<span>${esc(t)}</span>`).join('') || (demand ? '自定义需求' : '')}</div></div>
    </div>
    <p class="summary">${esc(summary)}</p>
    ${analysis ? `<div class="model-reason"><b>大模型 · ${esc(analysis.fit)}</b><p>${esc(analysis.reason)}</p>${analysis.gap ? `<small>需核对 · ${esc(analysis.gap)}</small>` : ''}</div>` : ''}
    <div class="terms">${terms}${demand ? '' : sampleButton(item)}${score != null ? `<small class="similarity" title="模型向量的余弦相似度，不代表概率">相似度 ${score.toFixed(3)}</small>` : ''}</div>
    ${warning}
    <small class="posted">${published}${edit}${own && ad ? `<span>推广至 ${when(item.promotedUntil)}</span>` : ''}
      ${own && !demand ? `<button type="button" hidden class="link" data-action="tab" data-id="trades" data-sale="${esc(id)}">查看交易</button>` : ''}</small>
    ${demand ? `<div class="buyer">${action('reputation', buyer, nameOf(s, buyer))}<small>${when(item.expiresAt)} 截止</small></div>` : profileLink(s, seller)}
    <footer><div><strong>${money(demand ? budget : price)}</strong>
    <small>${demand ? '预算' : modes[item.mode]}</small></div>
    <div class="card-actions">${chatButton(s,demand ? buyer : seller)}${actions}</div></footer></article>`;
}

export function browseRows(s, { tab, owner, asset, ranking, query }) {
  const rows = available(s, tab, asset ? 'others' : owner);
  const all = asset && tab === 'demands' ? rows.filter(d => fitsAsset(d, asset)) : rows;
  return ranking ? all.filter(i => ranking.has(i.id)).sort((a, b) => ranking.get(a.id) - ranking.get(b.id))
    : match(all, query, asset);
}

function ownerFilter(kind, current = 'all') {
  return `<div class="owner-filter" role="group" aria-label="${kind}发布者">
    ${Object.entries({ all: '全部', mine: '我的', others: '他人' }).map(([id, label]) =>
      `<button type="button" data-action="owner" data-id="${id}" aria-pressed="${current === id}">${label}${kind}</button>`).join('')}
  </div>`;
}

function sortSelect(demand, current = 'default') {
  const amount = demand ? '预算' : '价格';
  const options = { default: '综合排序', newest: '最新发布', oldest: '最早发布',
    amountAsc: amount + '从低到高', amountDesc: amount + '从高到低' };
  if (demand) options.ending = '即将截止';
  return `<select name="sort" aria-label="排序方式">${Object.entries(options).map(([value, label]) =>
    `<option value="${value}"${value === current ? ' selected' : ''}>${label}</option>`).join('')}</select>`;
}

function browse(s, filters, useMatcher) {
  const { tab, query, selected = [], scores, model, notice } = filters;
  const demand = tab === 'demands';
  const kind = demand ? '需求' : '挂单';
  const empty = filters.owner === 'mine' && !query && !selected.length
    ? `暂无我发布的有效${kind}` : `暂无匹配的${kind}`;
  const firstVisit = s.chain?.plugin && !query && !selected.length && (!filters.owner || filters.owner === 'all') &&
    (demand ? !s.demands.length : !s.listings.length);
  const noRows = firstVisit
    ? `<div class="empty market-start"><b>${s.chain.team ? '团队测试链' : '本机隔离链'}暂无${kind}</b><p>${s.chain.guest ? '连接钱包后，' : ''}${demand
        ? '可发布需求，说明需要的数据、预算和交付期限。' : '可从本地文件、文件夹或开放链接发布第一份数据。'}</p></div>`
    : `<div class="empty">${empty} ${action('clear', '', '清除筛选')}</div>`;
  const { items, choices } = tagStats(browseRows(s, filters), selected);
  const now = Date.now();
  const { page, pages, rows } = paginate(orderRows(items, filters, now), filters.page);
  const listings = new Map(s.listings.map(l => [l.id, l]));
  const rights = resaleLookup(s, listings);
  const canPromote = i => !demand && s.promotionPlan && i.seller === s.did && !rights(i.fingerprint)?.blocked;
  const sampleAmount = coinText(s.chain?.minimum ?? (demand ? '1000' : '1500'));
  const examples = demand ? ['连锁品牌', '预算 ' + sampleAmount + ' 以上'] : ['华东便利店', '餐饮点评语料'];
  return `<section class="hero">
    <h1>${titles[tab]}</h1>
    <form role="search">${icon('search')}<input name="q" type="search" aria-label="搜索${titles[tab]}" maxlength="160" autocomplete="off"
      placeholder="输入关键词或预算，如 ${esc(sampleAmount)}" value="${esc(query)}">
      <button class="primary">${model === 'user-llm' ? '发送并匹配' : model === 'custom' ? '匹配' : model && model !== 'auto' ? 'AI 匹配' : '搜索'}</button>
    </form>
    <div class="examples">
      <label>方式${modelSelect(model, s, true, useMatcher)}</label>
      ${model === null ? '' : action('model-settings', '', '大模型设置')}
      ${examples.map(q => action('example', q, esc(q))).join('')}
      ${demand && s.assets.length ? action('asset-match', '', '匹配我的数据') : ''}
      ${query ? action('clear-query', '', '清除') : ''}
    </div>
    ${model === 'user-llm' ? `<p class="model-target">提交后，将向 ${esc(s.modelDestination || '所选服务')} 发送搜索词或所选资产说明及候选公开信息，可能产生费用。</p>` : ''}
    <p class="search-status" role="status">${esc(notice)}</p>
  </section>
  <div class="bar">
    ${ownerFilter(kind, filters.owner)}
    <small aria-live="polite">${items.length} 条${kind}</small>
    ${sortSelect(demand, filters.sort)}
    ${identityIssue(s) ? '' : action(demand ? 'demand' : 'list', '', icon('plus') + (demand ? '发布需求' : '发布数据'), 'primary')}
    <div class="chips">
      ${action('category', '', '全部', selected.length ? '' : 'on')}
      <div class="quick-tags" aria-label="${selected.length ? '推荐筛选' : '热门标签'}">
        ${choices.slice(0, 8).map(({ name, count }) =>
          `<button type="button" data-action="category" data-id="${esc(name)}" title="${esc(name)} · ${count} 条"><span>${esc(name)}</span></button>`).join('')}
      </div>
      ${action('more-tags', '', '更多标签' + icon('down'), 'more-tags')}
    </div>
  </div>
  ${selected.length ? `<div class="selected-tags"><small>同时包含</small>${selected.map(t =>
    action('category', t, esc(t) + icon('close'), 'selected-tag')).join('')}${action('category', '', '清空标签')}</div>` : ''}
  <div class="grid">${rows.map(i => card(s, i, demand, scores?.get(i.id), demand && responsesFor(s, i, listings, rights),
    filters.explanations?.get(i.id), now, canPromote(i))).join('') || noRows}</div>
  ${pages > 1 ? `<div class="pager">${page ? action('page', page - 1, '上一页', 'outline') : ''}
    <small>第 ${page + 1} / ${pages} 页</small>${page + 1 < pages ? action('page', page + 1, '下一页', 'outline') : ''}</div>` : ''}`;
}

const paymentStatus = {
  ordered: '待核对交付材料，尚未锁款', expired: '错过锁款区块，买家可重新签字', pending: '锁款待确认',
  locked: '已锁款，等待领取', claimPending: '领取待确认', refundable: '领取已超时，原退款方可申请退款',
  refundPending: '退款待确认', refunded: '本金已退回', failed: '订单已取消',
  detached: '交易已撤块，请刷新核对', unknown: '资金状态待核实，请勿重复付款',
};

function statusOf(t) {
  if (t.status === 'ordered' && t.delivery === 'result') {
    if (t.inputFingerprint && !t.inputReceived) return '待传输买家输入文件 · 尚未锁款';
    if (!t.resultFingerprint) return '待卖家准备结果 · 尚未锁款';
  }
  if (t.network === 'xctest2') {
    if (t.fundingPending) return t.termsTxId ? '已提交成交存证备款 · 尚未锁款' : '已提交普通备款 · 尚未存证或锁款';
    if (t.status === 'ordered' && t.cloudStatus === 'sent') return '云盘密文地址已发送 · 尚未锁款';
    if (t.status === 'ordered' && t.prepared) return '已发送，等待买家确认锁款';
    if (t.status === 'ordered' && t.cloudStatus === 'requested') return '买家已登记接收公钥 · 等待卖家发送云盘密文';
    const funds = isConfirmed(t) ? '货款已结清' :
      Object.hasOwn(paymentStatus, t.status) ? paymentStatus[t.status] : paymentStatus.unknown;
    const target = t.delivery === 'link' ? '链接' : t.delivery === 'result' ? '结果' : '原件';
    return funds + ' · ' + target + (t.delivered ? '已核验签收' : disclosed(t) ? '签收未确认' : '未核验');
  }
  if (t.status === 'ordered') return '待传输密文';
  if (t.status === 'locked') return '已锁款 · 待签收';
  if (isConfirmed(t)) return t.delivered ? '已交付' : '已成交 · 待交付';
  if (t.status === 'failed') return '交易失败';
  if (t.status === 'approvalRequired') return '待主人再签';
  return '待链上确认';
}

// xctest2 的目标出块间隔为 120 秒（xchain/05-testnet/network.json），仅用于等待提示。
const teamBlockMinutes = 2;
export function settlementHint(t, chain) {
  const { status, lockHeight, firstClaim, lastClaim } = t;
  const height = chain?.height;
  if (t.network !== 'xctest2' || chain?.team !== true || chain.isolated || t.fundingPending ||
      !['locked', 'claimPending'].includes(status) ||
      ![height, lockHeight, firstClaim, lastClaim].every(Number.isSafeInteger) ||
      lockHeight <= 0 || height < lockHeight || firstClaim !== lockHeight + 6 || lastClaim !== lockHeight + 36 ||
      height >= lastClaim) return '';
  const blocks = firstClaim - height;
  if (status === 'claimPending') return blocks <= 1 ? '等待链上确认，确认后卖家到账' : '';
  if (blocks <= 0) return '已进入领取期，等待提交领取交易';
  return `距最早可领取还有 ${blocks} 个区块，约 ${blocks * teamBlockMinutes} 分钟`;
}

export function tradeNotices(t, chain) {
  const height = chain?.height;
  const hint = settlementHint(t, chain);
  let progress = '';
  const messages = [t.accountNotice, t.refundNotice];
  if (t.fundingPending) messages.push('备款确认后请买家在原订单继续锁款，不要重复备款。取消订单不退已付备款费。');
  if (t.issueReported) messages.push('买家曾反馈无法打开交付内容。请双方核实处理，反馈不影响评分或资金状态。');
  if (disclosed(t) && !isConfirmed(t)) messages.push('开包材料可能已公开，撤块和退款无法收回已取得的明文。');
  if (['locked', 'claimPending', 'detached', 'unknown'].includes(t.status) &&
      Number.isSafeInteger(height) && Number.isSafeInteger(t.lastClaim)) {
    const remaining = t.lastClaim - height;
    const deadline = remaining > 0 ? `距离领取截止还有 ${remaining} 个区块。停块不会自动退款。`
      : '领取窗口已结束，请核实结算和退款状态。';
    if (hint) progress = `<div class="settlement-progress">
      <b>${hint}</b>
      <div><span>锁款 #${t.lockHeight}</span><span>当前 #${height}</span><span>最早领取 #${t.firstClaim}</span></div>
      ${t.status === 'locked' && height < t.firstClaim ? `<small>按每块 ${teamBlockMinutes} 分钟估算，领取交易确认后卖家到账。</small>` : ''}
      <small>${deadline}</small>
    </div>`;
    else messages.push(deadline);
  }
  return progress + messages.filter(Boolean).map(msg => `<div class="notice">${esc(msg)}</div>`).join('');
}

export function permissionsView(t) {
  const roles = { claimant: '领取方', refundSigner: '退款签字方', refundDestination: '退款原址', refundController: '原址控制人' };
  return Object.entries(roles).map(([key, label]) =>
    `<div class="pair"><small>${label}</small><b>${esc(t.permissions?.[key] || '待核实')}</b></div>`).join('');
}

function transferLabel(t, seller) {
  if (t.fundingPending) return seller ? '拒绝订单' : '继续锁款';
  if (!seller && t.status === 'refundable' && !t.refundNotice) return '申请退款';
  const result = t.delivery === 'result', link = t.delivery === 'link';
  if (t.delivered) return seller ? '' : link ? '查看链接' : result ? '下载结果' : '下载数据';
  if (seller && t.network === 'xctest2' && t.prepared) return '';
  if (t.cloudStatus && t.status === 'ordered') return '云盘密文';
  if (result && t.status === 'ordered') {
    if (t.inputFingerprint && !t.inputReceived) return seller ? '接收输入文件' : '发送输入文件';
    if (!t.resultFingerprint) return seller ? '准备结果' : '等待结果';
  }
  if (t.network !== 'xctest2' || t.status === 'ordered') return (seller ? '发送' : '接收') + (link ? '链接' : result ? '结果' : '数据');
  if (seller) return '';
  if (t.status === 'expired') return '重新锁款';
  return isConfirmed(t) ? link ? '核验链接' : result ? '核验结果' : '核验原件' : '';
}

// 评价和回复独立标记，链上评价也可能收到本机回复。
export function recordBadge(offchain, id) {
  if (offchain !== true) return '';
  const valid = typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
  return ' <span class="level"' + (valid ? ' title="记录编号 ' + id + '"' : '') +
    '>本机链下记录' + (valid ? ' · ' + id.slice(0, 10) + '…' : '') + '</span>';
}

export function reviewReply(r) {
  if (r.reply == null) return '';
  const label = r.replyOffchain === true ? '回复' : '公开回复';
  return `<p>${label}　${esc(r.reply)}${recordBadge(r.replyOffchain, r.replyId)}</p>`;
}

export function automaticButtons(job) {
  const {stage,id} = job;
  if (stage === 'sent') return '';
  if (stage === 'running') return action('auto-pause',id,'暂停传输','outline');
  if (stage === 'ready') return action('transfer',id,'核验并付款','primary');
  if (stage === 'missing') return action('transfer',id,'重新关联文件','primary');
  return action('transfer',id,'传输选项','outline') +
    (stage === 'paused' ? action('auto-resume',id,'恢复传输','primary') : '');
}

function tradeCard(s, t) {
  const peer = peerOf(t, s.did);
  const l = s.listings.find(l => l.id === t.listingId);
  const local = s.canTransfer && isTransferable(t) && fileFingerprint(l?.fingerprint);
  const seller = t.seller === s.did;
  const auto = local && s.automatic && automaticOrder(s,t) && (s.automatic.get(t.id) || {id:t.id});
  const transfer = local && !auto && transferLabel(t, seller);
  const eligible = canReview(t);
  const writable = !identityIssue(s);
  const reviews = eligible ? s.reviews.filter(r => r.tradeId === t.id && [peer, s.did].includes(r.author)) : [];
  return `<article class="card trade">
    <div class="row"><span class="level">${s.did === t.buyer ? '买入' : '卖出'}</span><h3>${l ? dataTitle(l) : esc(t.listingId)}</h3><strong>${money(t.amount,s.chain)}</strong></div>
    <div class="terms">${action('reputation', peer, nameOf(s, peer))}${chatButton(s,peer)}<i></i>${modes[t.mode ?? l?.mode] || ''} · ${deliveries[t.delivery ?? l?.delivery] || ''}<i></i>${statusOf(t)}</div>
    ${auto ? `<p data-auto-transfer="${esc(t.id)}" data-stage="${auto.stage || 'checking'}">${esc(auto.text || '正在检查本机文件…')}</p>` : ''}
    ${tradeNotices(t, s.chain)}
    ${isConfirmed(t) && !eligible ? '<small>买家签收后双方可评价。</small>' : ''}
    ${reviews.map(r => `<div class="note"><b>${r.author === s.did ? '我的评价' : '对方评价'}</b> ${stars(r.score)}${recordBadge(r.offchain, r.id)}
      <p>${esc(r.text)}</p>${r.reply != null ? reviewReply(r) : writable && r.author === peer ? action('reply', r.id, '回复评价') : ''}</div>`).join('')}
    <footer><small>${t.network === 'xctest2' ? '订单 ' + esc(t.id) : esc(t.txId || t.id)}</small>${action('trade', t.id, '交易详情', 'outline')}
    ${transfer ? action('transfer', t.id, transfer, 'primary') : ''}
    ${auto ? '<span data-auto-buttons>' + automaticButtons(auto) + '</span>' : ''}
    ${t.network !== 'xctest2' && !local && s.canDeliver && seller && isConfirmed(t) && !t.delivered ? action('deliver', t.id, '执行交付', 'primary') : ''}
    ${writable && eligible && !reviews.some(r => r.author === s.did) ? action('review', t.id, '评价对方', 'soft') : ''}</footer>
  </article>`;
}

function trades(s) {
  const count = s.canTransfer && !s.automatic && pendingSales(s).length;
  const batch = count > 1 ? action('batch-transfer', '', '批量发送 (' + count + ')', 'primary') : '';
  const cards = s.trades.filter(t => peerOf(t, s.did)).map(t => tradeCard(s, t)).join('');
  return `<div class="row"><h1>我的交易</h1>${batch}</div>${cards || '<div class="empty">暂无交易</div>'}`;
}

function render(s, filters, demo, useMatcher) {
  if (!Object.hasOwn(titles, filters.tab)) filters = { ...filters, tab: 'plaza' };
  const { tab } = filters;
  const issue = identityIssue(s);
  const labels = { list: '挂单', review: '评价', reply: '回复', statement: '来源声明' };
  const pending = (s.pendingRecords ?? []).map(r => {
    const retry = ['unknown', 'detached'].includes(r.status);
    const status = r.status === 'detached' ? '已撤块' : retry ? '状态待核实' : '等待链上确认';
    return `<div class="notice">${esc(labels[r.type] || '记录')} · ${status} · ${esc(r.txId.slice(0, 12))}…
      ${retry && !issue ? action('retryRecord', r.txId, '重试原交易', 'outline') : ''}</div>`;
  }).join('');
  const page = tab === 'trades'
    ? trades(s)
    : browse(s, filters, useMatcher);
  return header(s, tab, demo) + `<main class="wrap">${issue ? `<div class="notice">${esc(issue)}</div>` : ''}${pending}${page}</main>`;
}

export { render, profileLink, statusOf };
