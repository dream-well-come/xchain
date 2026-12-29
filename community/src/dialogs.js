import { canResend } from './resend.js';
import { backupForm } from './backup-dialog.js';
import { walletIdentity, amountField, esc, icon, action, dataTitle, nameOf, money, when, options, modelSelect } from './ui.js';
import { licenses, modes, deliveries, deliveryOptions, demandOpen, fits, responsesFor, checkQuote, buyerTotal, settlementRangeIssue, canSample, canEditListing, canEditDemand, identityIssue, offchainListings, localFeedback } from './community.js';
import { peerOf, reputation, isConfirmed, canReview, canStartReview, validReviewMarker, ratingInfo } from './reputation.js';
import { chatButton, demandBudgetNotice, permissionsView, profileLink, productSummary, recordBadge, reviewStars, reviewReply, sampleButton, statusOf, tradeNotices } from './views.js';
import { models } from './match.js';
import { disclosed, fileFingerprint } from './trade.js';
import { resaleLookup } from './rights.js';
import { sampleLabel } from './sample.js';
import { MAX_READ_BYTES } from './source.js';
import { sourcePicker } from './publish-source.js';
import { rightsView } from './rights-view.js';
import { deliveryEvidence } from './delivery-evidence.js';

const row = (label, value) => `<div class="pair"><small>${label}</small><b>${esc(value)}</b></div>`;
const hidden = (key, value) => `<input type="hidden" name="${key}" value="${esc(value)}">`;
const reference = (kind, item, editing = false) => hidden(kind + 'Id', item.id) +
  (editing || item.revision ? hidden(kind + 'Revision', item.revision ?? 0) : '');
const area = (key, label, value = '') => `<label>${label}<textarea name="${key}" maxlength="500" required>${esc(value)}</textarea></label>`;
const select = (key, label, values, current) => `<label>${label}<select name="${key}">${Object.entries(values).map(([id, name]) =>
  `<option value="${esc(id)}"${id === current ? ' selected' : ''}>${esc(name)}</option>`).join('')}</select></label>`;

function tagField(tags, model) {
  const ai = models[model]?.label;
  return `<div class="tag-field"><label>公开标签（选填）<input name="tags" maxlength="180" value="${esc(tags?.join('、'))}"
    placeholder="逗号或顿号分隔，最多 8 个，每个限 20 字"></label>
    <div>${action('suggest', '', '推荐标签')}${ai ? action('synonym', '', '查找近义标签') : ''}
      <small>${ai || '关键词匹配'}</small></div>
    <div class="suggestions" role="status"></div></div>`;
}

export function updateDelivery(form) {
  const { fingerprint, delivery } = form.elements;
  const choices = deliveryOptions(fingerprint.value), previous = delivery.value;
  delivery.innerHTML = options(choices);
  if (Object.hasOwn(choices, previous)) delivery.value = previous;
  const helper = form.querySelector('.assistant');
  if (helper) helper.hidden = delivery.value === 'link';
}

function publish(s, model, draft, edit, demandId) {
  const asset = edit ?? draft?.asset ?? {};
  const picking = !edit && !draft;
  const sampleable = canSample(asset.fingerprint) && !(draft?.file?.size > MAX_READ_BYTES);
  const sample = sampleable && edit?.sample;
  const rights = picking ? { blocked: true, html: '' } : rightsView(s, asset.fingerprint);
  const target = demandId && s.demands.find(d => d.id === demandId);
  return [edit ? '修改挂单' : draft?.importTxId ? '导入已上链挂单' : '发布数据', `
    ${picking ? sourcePicker() + action('assess-data', '', '选择新文件或评估数据', 'link', demandId) : ''}
    ${edit ? reference('listing', edit, true) + '<p>只修改当前挂单，原资产和数据指纹保持不变。响应需求或有人发起交易后不能修改。</p>' +
      (s.chain && !offchainListings(s) ? '<div class="notice">保存将提交新版挂单并收取链上手续费。等待确认期间旧版不可交易。</div>' : '')
      : '<p>发布指纹、公开挂单信息和你自愿展示的样本。请勿在摘要或证据中填写原文、密钥或私密链接。</p>'}
    ${s.chain && offchainListings(s) && !draft?.importTxId ? '<div class="notice">使用当前身份在链下签名，立即生效，不收取挂单费用。买家备款时，成交条款摘要随备款交易上链。</div>' : ''}
    ${draft?.importTxId ? row('外部交易编号', draft.importTxId) + '<p>导入只关联原交易，不会签发新交易。挂单字段须与原交易一致。</p>' : ''}
    ${draft?.handoff ? `<div class="notice">来自 ${draft.handoff.origin?.startsWith('https://') ? esc(draft.handoff.origin) : 'MindPack'} · 请核对发布身份和脱敏内容。<br><span data-handoff-owner>${esc(s.did)}</span>
      <a class="link" data-backup-zip download="${draft.handoff.origin?.startsWith('https://') ? 'dataset' : 'mindpack-dataset'}.zip">下载本次原件 ZIP</a></div>` : ''}
    ${s.automatic ? '<p class="note">本机保留加密副本，挂单会显示近期在线状态。下单后双方在线时自动传输密文，直连可能让对方看到网络地址。签单时请核对钱包提示。</p>' :
      s.canTransfer && (picking || draft?.file) ? '<p class="note">确认后在本浏览器保存加密副本，请保留原件。直传挂单会显示设备近期在线状态，选择实时直传时双方需同时在线。</p>' : ''}
    ${target ? `<div class="notice">目标需求 · ${esc(target.title)}，预算 ${money(target.budget,s.chain)}。挂单发布后再由你提交响应。</div>` : ''}
    ${hidden('fingerprint', asset.fingerprint)}
    ${picking ? '' : row('数据指纹', asset.fingerprint) + row('类型', asset.level === 'raw' ? '原始数据' : '已整理')}
    <label>挂单标题<input name="title" maxlength="80" required value="${esc(asset.title)}"></label>
    <div data-rights${rights.html ? '' : ' hidden'}>${rights.html}</div>
    ${draft || edit ? '' : `
    <details class="assistant" hidden><summary>生成摘要（可选）</summary>
      <label>本机摘要素材<textarea class="source" maxlength="12000" autocomplete="off" placeholder="粘贴数据说明、字段描述或文档段落。留空时从本机文本文件读取素材。"></textarea></label>
      <div class="row">${modelSelect(model, s)}${action('summarize', '', '生成摘要', 'soft')}</div>
      <small>素材只在本机处理，最多 12000 字。采用前请核对内容与隐私。</small>
      <p class="summary-status" role="status"></p>
      <div class="draft" hidden><p></p>${action('apply', '', '填入公开摘要')}</div>
    </details>`}
    ${area('summary', '公开摘要', asset.summary)}
    ${tagField(asset.tags, model)}
    <div class="fields">${select('license', '授权用途', licenses, edit?.license ?? target?.license)}${select('mode', '交易方式', s.chain ? { bundle: modes.bundle } : modes, edit?.mode)}</div>
    <div class="fields">${select('delivery', '交付方式', deliveryOptions(asset.fingerprint), edit?.delivery)}${amountField('price', '价格', edit?.price)}</div>
    ${s.chain ? `<small>最低成交额 ${money(s.chain.minimum,s.chain)}。成交时从价格中扣除佣金 ${money(s.chain.commission,s.chain)}。</small>` : ''}
    <label>公开来源证据（选填）<input name="evidence" maxlength="500" value="${esc(edit?.evidence)}" placeholder="证据编号或公开引用"></label>
    <fieldset data-sampling${picking || asset.fingerprint?.startsWith('link-v1:') ? ' hidden' : ''}><label><input type="checkbox" data-sample${sampleable ? '' : ' disabled'}${sample ? ' checked' : ''}> 从原数据抽样展示</label>
      <small data-no-source${sampleable ? ' hidden' : ''}>仅支持从 32 MiB 以内的本机原件抽样。更大文件和开放链接可直接发布。</small></fieldset>
    <div class="sample-field"${sample ? '' : ' hidden'}>
      <label>抽样比例（%）<input type="number" name="sampleRate" min="0.01" max="99.99" step="0.01" placeholder="0.01 至 99.99" ${sample ? `value="${esc(sample.rate)}"` : 'disabled'} required></label>
      <small>按比例向下取整。单个 CSV、TSV 另显表头。整包优先抽取正文非空行，无正文时取 JSON，纯二进制按字节。样本最多 2 MiB。</small>
      <div class="sample-preview">${sample ? '比例未变，保留原样本。' : ''}</div>
      <div class="notice">确认发布后，任何人都能查看这份样本。样本保留原文，请先核对是否包含隐私。</div>
    </div>`, edit ? '保存修改' : draft?.importTxId ? '确认导入' : '确认发布', rights.blocked];
}

function createDemand(model, chain, edit) {
  const date = new Date(edit?.expiresAt ?? Date.now() + 7 * 86400000);
  const deadline = new Date(+date - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  return [edit ? '修改需求' : '发布需求', `${edit ? reference('demand', edit, true) : ''}
    <label>需求标题<input name="title" maxlength="80" required value="${esc(edit?.title)}" placeholder="需要什么数据？"></label>
    ${area('summary', '需求说明', edit?.summary)}
    ${tagField(edit?.tags, model)}
    <div class="fields">${amountField('budget', '最高标价预算', edit?.budget)}${amountField('maxTotal', '含费上限', edit?.maxTotal, '选填，不限')}</div>
    ${chain ? `<small>最低标价 ${money(chain.minimum,chain)}。${buyerTotal(0, chain) == null ? '费用待核实，暂不能设置含费上限。' :
      `买家总支出按标价加备款费 ${money(chain.fundingFee ?? 0,chain)}、锁款费 ${money(chain.lockFee,chain)} 和结算费 ${money(chain.settleFee,chain)} 计算。`}</small>` : ''}
    <div class="fields">${select('license', '要求的授权用途', { '': '不限', ...licenses }, edit?.license)}<label>响应截止时间<input type="datetime-local" name="expiresAt" value="${deadline}" data-original="${+date}" required></label></div>
    <fieldset><legend>可接受的交付方式</legend>${Object.entries(deliveries).map(([id, label]) =>
      `<label><input type="checkbox" name="deliveries" value="${id}"${!edit || edit.deliveries.includes(id) ? ' checked' : ''}>${label}</label>`).join('')}</fieldset>
    <p>${edit ? '收到响应后不能再修改需求。' : '需求在社区公开，收到响应后由你选择挂单并确认交易。'}</p>`, edit ? '保存修改' : '发布需求'];
}

function respond(s, d, listingId) {
  if (!d || !demandOpen(s, d)) return ['需求已失效', '<p>需求已截止或已接单，请刷新广场。</p>'];
  const warning = demandBudgetNotice(s, d);
  if (warning) return ['含费上限超出范围', warning];
  const brief = `<h3>${esc(d.title)}</h3><p>${esc(d.summary)}</p>${row('预算', money(d.budget,s.chain))}
    ${d.maxTotal ? row('含费上限', money(d.maxTotal,s.chain)) : ''}${row('授权用途', licenses[d.license] ?? '不限')}
    ${row('接受交付', d.deliveries.map(key => deliveries[key]).join(' / '))}${row('截止', when(d.expiresAt))}`;
  const listings = new Map(s.listings.map(l => [l.id, l]));
  const rights = resaleLookup(s, listings);
  const responses = responsesFor(s, d, listings, rights);
  const terms = (l, withTitle = false) => [modes[l.mode], withTitle && l.title, money(l.price,s.chain), licenses[l.license], deliveries[l.delivery]].filter(Boolean).join(' · ');
  if (d.buyer === s.did) {
    if (s.chain && buyerTotal(0, s.chain) == null) {
      return ['查看响应', brief + '<p>费用待核实，请确认钱包费用后刷新，重新查看有效响应。</p>'];
    }
    return ['查看响应', brief + (responses.map(l => `<div class="note"><h3>${dataTitle(l)}</h3>
      <p>${nameOf(s, l.seller)} · ${esc(terms(l))}</p>
      <div class="card-actions">${action('assess-listing', l.id, '数据评估', 'outline', d.id)}
        ${identityIssue(s) ? '' : action('buy', l.id, '查看并交易', 'soft', d.id)}</div></div>`).join('') || '<p>暂无有效响应。</p>')];
  }
  const mine = s.listings.filter(l => l.seller === s.did && (!listingId || l.id === listingId) &&
    fits(d, l, s.chain, s.did) && !responses.includes(l) && !rights(l.fingerprint)?.blocked);
  const sent = responses.some(l => l.seller === s.did && (!listingId || l.id === listingId));
  if (!mine.length) return ['响应需求', brief + (sent ? '<p>已提交响应，等待需求方确认。</p>'
    : `<p>暂无符合预算、含费上限、授权和交付要求的挂单。</p>${action('list', '', '发布数据', 'soft', d.id)}`)];
  // 计费方式放在标题之前，长标题和窄屏下也能区分同名挂单。
  return ['响应需求', brief + reference('demand', d) + `<label>选择我的挂单
    <span class="offer-picker"><span aria-hidden="true">${esc(terms(mine[0], true))}</span>
      <select name="listingId">${mine.map(l =>
        `<option value="${esc(l.id)}" data-price="${esc(l.price)}" data-revision="${esc(l.revision ?? 0)}">${esc(terms(l, true))}</option>`
      ).join('')}</select>
    </span></label><p>提交后挂单和需求均不可修改。买方确认后才会发起交易。</p>
    ${s.chain && d.maxTotal ? '<small>初筛已计锁款费和结算费，买家的额外备款费由其钱包另行核对。</small>' : ''}`, '提交响应'];
}

function fees(amount, terms, settled = false, chain = terms) {
  const { commission, lockFee, settleFee, fundingFee = '0' } = terms;
  const total = buyerTotal(amount, terms);
  if (commission == null || total == null) return '<small>费用明细待核实</small>';
  return `<div class="note">
    ${row(settled ? '卖家实收' : '约定卖家净收', money(BigInt(amount) - BigInt(commission),chain))}
    ${row('成交佣金', money(commission,chain))}${row('备款费', money(fundingFee,chain))}${row('锁款费', money(lockFee,chain))}${row('结算费', money(settleFee,chain))}
    ${row('买家锁款总支出', money(total,chain))}</div>`;
}

function canBackup(t, state) {
  return state.canTransfer && !state.chain?.guest && t?.network === 'xctest2' && t.buyer === state.did &&
    fileFingerprint(t.delivery === 'result' ? t.resultFingerprint : t.fingerprint);
}

function chainDetail(t, state) {
  const { chain, did, canTransfer } = state;
  // 仅导出核对资金和签收需要的字段，避免带出分析请求、文件指纹和身份材料。
  const keys = ['network','id','listingId','termsHash','termsTxId','delivery','amount','fundingFee','lockFee','settleFee','commission','sellerNet',
    'status','delivered','lockTxId','lockHeight','lockBlockHash','pendingTxId','txId','height','blockHash','settlement','disclosureRisk'];
  const record = Object.fromEntries(keys.map(k => [k,t[k]]));
  if (t.claimHistory?.length) record.claimHistory = t.claimHistory.map(({ txId, lockTxId, height, blockHash }) =>
    ({ txId, lockTxId, height, blockHash }));
  const data = encodeURIComponent(JSON.stringify({ ...record, observedHeight: chain.height }, null, 2));
  const ticket = canTransfer && did === t.buyer && t.lockTxId && t.lockHeight &&
    !['confirmed', 'refunded', 'failed'].includes(t.status);
  const inspect = canTransfer && did === t.buyer && (disclosed(t) || isConfirmed(t));
  return row('订单编号', t.id) + row('网络', 'xctest2 · 当前高度 ' + chain.height) +
    (t.termsHash ? row('成交条款摘要', t.termsHash) : '') +
    (t.termsTxId ? row('成交存证备款交易', t.termsTxId) : '') +
    row('买家签收', t.delivered ? '已确认' : '未确认') +
    (canTransfer && canResend(t,state) ? action('resendCipher', t.id, '导出原单密文', 'outline') +
      '<small role="status">仅供补发给原买家。导出的密文不含钥匙，买家还需保留原单解密材料。</small>' : '') +
    (did === t.buyer && t.digest && t.termsHash && t.proofPolicy === 'hkdf-zk-v1' && chain?.team && chain.plugin ?
      (t.lockTxId ? action('savePurchase', t.id, '另存完整恢复包', 'outline') +
        '<small role="status">可保存到自选同步盘，用原钱包恢复。含锁款编号、签名时间、加密凭据和密文。</small>' : '') +
      action('saveCipher', t.id, '另存原单密文', 'outline') +
      '<small role="status">密文需配合钱包「恢复购买数据」中的本单凭据使用。</small>' : '') +
    (canBackup(t, state) ? '<div class="row">' + action('backupExport', t.id, '备份本单', 'outline') +
      action('backupImport', t.id, '恢复交易备份', 'outline') + '</div><small>更换设备前请保存加密交易备份。仅恢复钱包无法找回本机文件。</small>' : '') +
    (inspect ? action('inspectCopy', t.id, '核验本机副本', 'outline') + '<small role="status">只读本机缓存，不会发起签收。</small>' : '') +
    fees(t.amount, t, isConfirmed(t),chain) + (t.maxTotal ? row('含费上限', money(t.maxTotal,chain)) : '') + permissionsView(t) +
    (t.lockTxId ? row('锁款交易', t.lockTxId) + row('锁款输出', 0) : '') +
    (t.lockHeight != null ? row('锁款高度 / 块内序号', t.lockHeight + ' / ' + t.lockIndex) +
      row('锁款区块', t.lockBlockHash) + row('可领取区块', t.firstClaim + ' 至 ' + t.lastClaim) +
      row('最早退款区块', t.firstRefund) : '') +
    (t.pendingTxId ? row('待核交易', t.pendingTxId) : '') +
    (t.txId ? row(t.settlement === 'refunded' ? '退款交易' : '领取交易', t.txId) +
      row('结算高度 / 块内序号', t.height + ' / ' + t.index) + row('结算区块', t.blockHash) : '') +
    (record.claimHistory ?? []).filter(c => c.txId !== t.txId || c.blockHash !== t.blockHash)
      .map(c => '<div class="note">历史领取记录（非当前结算）' + row('原领取交易', c.txId) + row('原锁款交易', c.lockTxId) +
        row('原领取高度', c.height ?? '未确认') + row('原领取区块', c.blockHash ?? '未确认') + '</div>').join('') +
    (t.status === 'refunded' ? row('退回原址的本金', money(t.amount,chain)) + '<small>已付手续费不退。原址到账后的支出权限须由钱包另行核验。</small>' : '') +
    (ticket ? action('refundTicket', t.id, '保存退款凭据', 'outline') + '<small>请妥善保管。凭据供独立钱包核对原单，仍需原退款权限签字。</small>' : '') +
    `<a class="link" download="community-order.json" href="data:application/json;charset=utf-8,${esc(data)}">下载对账记录</a>
      <small>含交易编号和金额，请谨慎分享。该记录仅供核对，以有效链为准。</small>`;
}

function listing(s, l, buying, demandId) {
  if (!l) return ['数据详情', '<p>原挂单记录不可用。</p>'];
  const sources = s.statements.filter(x => x.fingerprint === l.fingerprint);
  const result = l.delivery === 'result';
  const local = s.canTransfer && fileFingerprint(l.fingerprint);
  const rights = rightsView(s, l.fingerprint, l.seller);
  const demand = demandId && s.demands.find(d => d.id === demandId);
  const hint = buying && s.chain && ratingInfo(s, l.seller, 'seller').hint;
  const body = `<h3>${esc(l.title)}</h3><p>${esc(l.summary)}</p>${s.chain?.plugin || l.productRating ? productSummary(l, true) : ''}${profileLink(s, l.seller)}${chatButton(s,l.seller)}
    ${hint ? '<small>' + hint + '</small>' : ''}
    ${rights.html}
    ${l.active === false ? '<small>该挂单已下架</small>' : ''}
    ${l.level ? row('数据类型', l.level === 'raw' ? '原始数据' : '已整理') : ''}
    ${l.tags?.length ? row('数据标签', l.tags.join('、')) : ''}
    ${sampleButton(l, true)}
    ${row('授权与计费', licenses[l.license] + ' · ' + modes[l.mode])}${row('交付方式', deliveries[l.delivery])}
    ${local ? deliveryEvidence(l, { chain: Boolean(s.chain) }) :
      result ? '<small>卖家自行处理请求并交付结果文件，买家无法获得原始数据。结果质量需双方另行约定。</small>' :
      l.delivery === 'link' ? '<small>只传输加密的链接文本。签收核验地址指纹，无法保证远端内容、访问权限和有效期。</small>' : ''}
    ${row('价格', money(l.price,s.chain))}${row('数据指纹', l.fingerprint)}${l.evidence ? row('来源证据', l.evidence) : ''}
    <div class="row"><b>来源声明 (${sources.length})</b>${!buying && !identityIssue(s) ? action('statement', l.id, '发布声明') : ''}</div>
    ${sources.map(x => `<div class="note"><b>${nameOf(s, x.author)}</b>${recordBadge(x.offchain, x.id)}<p>${esc(x.text)}</p></div>`).join('')}
    <p>${s.chain ? l.offchain ? '挂单由卖家在链下签名，签名不证明数据权属。' : '链上登记仅证明登记先后。' : ''}平台不核验来源和质量，纠纷由双方处理。</p>`;
  if (!buying) return ['数据详情', body];
  if (demandId && (!demand || demand.buyer !== s.did || !demandOpen(s, demand) || !responsesFor(s, demand).includes(l))) {
    return ['响应已失效', '<p>请返回需求广场，重新查看有效响应。</p>'];
  }
  const order = (demand ? row('关联需求', demand.title) + reference('demand', demand) : '')
    + body + reference('listing', l) + hidden('price', l.price)
    + (result ? area('analysis', '分析请求（链下发送给卖家）') : '')
    + (result && local ? `<label>买家输入文件（选填，最多 2 GiB）<input type="file" name="buyerFile"></label>
      <small>${s.automatic ? '下单后双方在线即自动发送输入文件。' : '下单后请在「我的交易」主动发送输入文件。'}卖家可在付款前收到明文，无法撤回。请确认有权分享并先脱敏。</small>` : '');
  if (s.chain) {
    if (!local || l.mode !== 'bundle') return ['暂不可购买', '<p>当前测试链仅支持整包加密直传。</p>'];
    const total = buyerTotal(l.price, s.chain);
    if (total == null) return ['暂不可购买', '<p>费用待核实，请先确认买家钱包的备款费。</p>'];
    const range = settlementRangeIssue(total, demand?.maxTotal);
    if (range) return ['暂不可购买', `<p>${esc(range)}</p>`];
    if (s.identities.find(i => i.did === s.did)?.ownerDid) return ['需要本人签字', '<p>请使用本人的独立账户发起交易。</p>'];
    try { checkQuote(s.chain, l.price); }
    catch (e) { return ['暂不可购买', `<p>${esc(e.message)}</p>`]; }
    return ['确认交易', order + fees(l.price, s.chain) + (demand?.maxTotal ? row('含费上限', money(demand.maxTotal,s.chain)) : '') +
      (s.automatic ? '<p>创建订单时不扣款。双方在线时自动收发密文，直连可能让对方看到网络地址。请在「我的交易」核对交付材料和费用后再确认锁款。</p>' :
        '<p>创建订单时不扣款。请在「我的交易」接收密文，核对交付材料和费用后再确认锁款。</p>') +
      (offchainListings(s) ? '<p>成交条款摘要随备款交易上链。新版钱包可一次确认，备款入块后自动锁款。中断后请在原单继续，勿重复备款。</p>' : '') +
      '<div class="notice">从锁款块起，第 6 至 36 块可领取。未领取时，原退款方可从第 37 块起签字退回本金，手续费不退。有效领取后即结清，开包失败或质量问题由双方协商。</div>',
      '创建订单', rights.blocked];
  }
  return ['确认交易', order +
    `<div class="notice">${local ? '本地加密直传。下单后双方须同时打开「我的交易」，选择同一订单进行连接。请先确认卖家可上线。' :
      result ? '只收到分析结果，结果是否可信取决于卖方机器，风险由买方承担。' : '付款后由卖方交付钥匙。买方取得明文后无法收回。'}平台不托管资金。</div>`,
    `确认交易 · ${money(l.price,s.chain)}`, rights.blocked];
}

function roleSummary(title, r) {
  const score = r.score100 == null ? '暂不出分' : (r.score100 / 100).toFixed(2) + ' / 5';
  const signals = [r.returned && r.returned + ' 笔收款转回', r.reciprocal && r.reciprocal + ' 笔双向成交',
    r.unknown && r.unknown + ' 笔待核'].filter(Boolean);
  return `<section class="role-score"><b>${title}</b>
    ${row(r.provisional ? '初步评分' : '参考评分', score)}
    ${row('独立交易对手', r.peers + ' 位 · ' + r.trades + ' 笔结清')}
    ${row('收到评价', r.reviewers + ' 位 · ' + r.reviews + ' 笔')}
    ${row('计分来源', r.counted + ' 位 · 合计权重 ' + (r.weight100 / 100).toFixed(2))}
    ${r.counted && r.matureCount != null ? row('其中成熟评价人', r.matureCount + ' 位 · 权重 ' + (r.matureWeight100 / 100).toFixed(2)) : ''}
    ${row('短期回流信号', signals.join(' · ') || (r.trades ? '已核记录中未发现' : '暂无成交'))}</section>`;
}

function chainReputation(s, did) {
  const { r, age, hint } = ratingInfo(s, did);
  if (!r) return '<p>暂无可核实的链上信誉记录，建议先小额试单。</p>';
  return `${row('首次活跃', age == null ? '登记高度待核' : '#' + r.firstHeight + ' · 距今 ' + age + ' 块')}
    ${r.seller ? roleSummary('卖家信誉', r.seller) + roleSummary('买家信誉', r.buyer) : roleSummary('历史综合信誉', r)}
    ${hint ? '<p>' + hint + '</p>' : ''}
    <details><summary>如何计算信誉</summary>
      <p>货款结清后，已公开的评价按相同规则计分。评价时未签收会单独标注。买家、卖家和每个商品分别统计。同一对手只保留最近一票，交易金额不影响权重。</p>
      <p>新评价人以 0.2 权重计入。锁款前已登记满 144 块，且同角色已有另外两位符合条件的独立签收对手时，按历史评价给出 0.2 至 1 的权重。</p>
      <p>至少两位成熟评价人且其权重合计达到 1，才显示正式参考分。样本不足时加入一票权重为 1 的中性 3 星来计算初步评分，没有有效票则不出分。</p>
      <p>首次活跃取 DID 登记高度，已知关联身份合并计算。36 块内双向成交或收款首次支出直接转回买家的订单，以及证据待核的订单不计分。回流信号无法覆盖多跳转账，也不等同于刷单。</p>
    </details>
    ${s.chain.guest && r.reviews ? '<small>连接钱包后可查看评价明细。</small>' : ''}`;
}

function reputationView(s, did) {
  const { tradeCount, score, counterparties, entries } = reputation(did, s.trades, s.reviews);
  const { ownerDid: owner, status } = s.identities.find(i => i.did === did) ?? {};
  const labels = { active: '使用中', pending: '待核实', conflict: '冲突待核', recovering: '找回待生效', retired: '已退役' };
  return ['信誉明细', `<h3>${nameOf(s, did)}</h3><p>${esc(did)}</p>${owner ? row('AI 代理所属身份', owner) : ''}
    ${status ? row('身份状态', labels[status] ?? '待核实') : ''}
    ${s.chain ? chainReputation(s, did) : row('演示金额加权评分', score ? score.toFixed(2) + ' / 5' : '暂无评分') +
      row('成交笔数', tradeCount) + row('收到评价', entries.length + ' 笔') + row('评价来自', counterparties + ' 位交易对手')}
    ${(s.chain?.guest ? [] : entries).map(({ review: r, trade }) => `<div class="note">
      <b>${nameOf(s, r.author)}</b> 评${trade.seller === did ? '卖家' : '买家'} ${reviewStars(r, trade)}${recordBadge(r.offchain, r.id)}<p>${esc(r.text)}</p>
      <small>成交金额 ${money(trade.amount,s.chain)} · ${esc(trade.txId)}</small>
      ${reviewReply(r)}</div>`).join('')}`];
}

function promotion(item, plan) {
  const { price, durationMs, demo } = plan;
  const duration = durationMs % 3600000 === 0 ? durationMs / 3600000 + ' 小时' : durationMs / 60000 + ' 分钟';
  return ['付费推广', hidden('listingId', item.id) + hidden('price', price) + hidden('durationMs', durationMs) +
    hidden('requestId', crypto.randomUUID()) + row('挂单', item.title) + row('推广时长', duration) +
    row('一次性费用', money(price)) + '<p>付款确认后，在数据广场的综合排序中优先展示并标注「推广」。仅对符合筛选条件的结果生效，按时间或价格排序时不优先。到期自动结束。</p>' +
    (demo ? '<div class="notice">本地演示使用模拟付款，不会扣除真实资金。</div>' : ''),
    (demo ? '确认模拟支付' : '确认支付') + ' · ' + money(price)];
}

function content(s, type, id, demandId, model, draft) {
  const local = localFeedback(s, type);
  const issue = identityIssue(s);
  if (issue && (['list','editListing','withdraw','demand','editDemand','buy','offer','statement','review','reply','promote'].includes(type)
    || (type === 'respond' && !s.demands.some(d => d.id === id && d.buyer === s.did)))) {
    return ['当前操作已暂停', `<div class="notice">${esc(issue)}</div>`];
  }
  const trade = s.trades.find(t => t.id === id);
  const item = s.listings.find(l => l.id === (type === 'trade' || type === 'deliver' ? trade?.listingId : id));
  if (['trade', 'deliver', 'review'].includes(type) && !peerOf(trade, s.did)) return ['交易不可用', '<p>请刷新后重试。</p>'];
  switch (type) {
    case 'backupExport':
    case 'backupImport': return canBackup(trade, s) ? backupForm(trade, type === 'backupImport')
      : ['交易不可用', '<p>请使用原买家身份核对订单。</p>'];
    case 'reputation': return reputationView(s, id);
    case 'list': return publish(s, model, draft, null, demandId || draft?.target);
    case 'editListing': return item && canEditListing(s, item) ? publish(s, model, null, item)
      : ['无法修改挂单', '<p>挂单已失效、已用于响应或已有交易，请刷新核对。</p>'];
    case 'withdraw': return offchainListings(s) && canEditListing(s, item)
      ? ['撤销挂单', reference('listing', item, true) + row('挂单标题', item.title) + row('价格', money(item.price,s.chain)) +
        '<p>撤销后挂单和公开样本立即下架，原资产和已有链上记录不变。</p>' +
        (item.promotedUntil > Date.now() ? '<p>该挂单仍在推广期内，撤销后将停止展示。</p>' : ''), '确认撤销']
      : ['无法撤销挂单', '<p>挂单已失效、已用于响应或已有交易，请刷新核对。</p>'];
    case 'editDemand': {
      const demand = s.demands.find(d => d.id === id);
      return demand && canEditDemand(s, demand) ? createDemand(model, s.chain, demand)
        : ['无法修改需求', '<p>需求已截止、已收到响应或已有交易，请刷新核对。</p>'];
    }
    case 'sample': return ['公开样本', item?.sample && item.active !== false && canSample(item.fingerprint, item.delivery)
      ? `<h3>${esc(item.title)}</h3>${chatButton(s,item.seller)}<p>${esc(sampleLabel(item.sample))}</p><div class="sample-preview">正在读取样本…</div>
        <small>此样本由卖家发布，所有人看到相同内容。完整数据需在交付后核验。</small>`
      : '<p>当前挂单没有可查看的样本。</p>'];
    case 'promote': return promotion(item, s.promotionPlan);
    case 'asset-match': return ['匹配我的数据', `<p>${model === 'user-llm'
      ? '确认后将向 ' + esc(s.modelDestination) + ' 发送所选资产的标题、标签、摘要和候选需求，可能产生费用。'
      : '用资产标题、标签与摘要匹配其他人的公开需求。'}</p>
      ${select('fingerprint', '选择资产', Object.fromEntries(s.assets.map(a => [a.fingerprint, a.title])))}
      ${action('match-selected', '', '匹配需求', 'primary')}`];
    case 'demand': return createDemand(model, s.chain);
    case 'respond': return respond(s, s.demands.find(d => d.id === id));
    case 'offer': return respond(s, s.demands.find(d => d.id === demandId), id);
    case 'details':
    case 'buy': return listing(s, item, type === 'buy', demandId);
    case 'statement': return ['发布来源声明', hidden('listingId', id) + row('数据指纹', item.fingerprint) +
      (local ? '<p>用当前身份说明来源。声明不代表平台确认权属。</p>' : '<p>作为原主人，以当前身份公开说明来源。声明不代表平台确认权属。</p>') +
      area('text', local ? '声明内容' : '公开声明'), '发布声明'];
    case 'deliver': return ['执行交付', hidden('tradeId', id) + row('交易编号', trade.txId) +
      row('买方', trade.buyer) + chatButton(s,trade.buyer) + row('交付方式', deliveries[trade.delivery ?? item?.delivery]) +
      '<p>通过交付通道向买方发送约定的钥匙或分析结果。请确认交易编号和买方身份。</p>', '确认交付'];
    case 'trade': return ['交易详情', `<h3>${item ? dataTitle(item) : esc(trade.listingId)}</h3>
      ${row('交易对手', peerOf(trade, s.did))}${chatButton(s,peerOf(trade,s.did))}${row('金额', money(trade.amount,s.chain))}
      ${row('授权用途', licenses[trade.license ?? item?.license])}${row('交易方式', modes[trade.mode ?? item?.mode])}
      ${row('交付方式', deliveries[trade.delivery ?? item?.delivery])}${row('状态', statusOf(trade))}
      ${tradeNotices(trade, s.chain)}
      ${s.canTransfer && fileFingerprint(item?.fingerprint) &&
        (['ordered', 'expired', 'pending', 'locked', 'claimPending'].includes(trade.status) || isConfirmed(trade))
        ? deliveryEvidence(item, { chain: trade.network === 'xctest2' }) : ''}
      ${trade.delivery === 'result' ? row('分析请求', trade.analysis ?? '—') +
        (trade.inputFingerprint ? row('输入文件指纹', trade.inputFingerprint) + row('输入状态', trade.inputReceived ? '卖家已接收' : '待传输') : '') +
        row('结果指纹', trade.resultFingerprint ?? '待卖家准备') : ''}
      ${trade.network === 'xctest2' ? chainDetail(trade, s) :
        row('交易编号', trade.txId || '暂未返回') + row('区块高度', trade.height ?? '—')}`];
    case 'review': {
      if (!canStartReview(trade, s.did)) return ['暂不可评价', '<p>请核对结清状态。未签收时由买家先发起评价。</p>'];
      const existing = s.reviews.filter(r => r.tradeId === id);
      if (existing.some(r => r.author === s.did)) return ['已评价', '<p>每笔交易只能评价一次。</p>'];
      if (trade.reviewClosed) return ['互评期已结束', '<p>仍可回复对方的评价。</p>'];
      const buyer = trade.buyer === s.did;
      const choices = options({ 1: '1 星', 2: '2 星', 3: '3 星', 4: '4 星', 5: '5 星' });
      const blind = local && !existing.length;
      const info = trade.reviewUntil ? '请在 ' + when(trade.reviewUntil) + ' 前提交，提交后双方评价一同公开。' :
        '双方提交后同时公开。若只有一方提交，首评 7 天后公开，届时另一方只能回复。';
      return ['评价对方', hidden('tradeId', id) + row('成交金额', money(trade.amount,s.chain)) + chatButton(s,peerOf(trade,s.did)) +
        (!trade.delivered ? '<div class="notice">此条评价将标注「评价时未签收」，公开后按相同规则计分。评价不会签收、退款或阻止后续核验。请勿泄露文件、链接或密钥。</div>' : '') +
        (blind ? '<div class="notice">双盲互评 · ' + info + '</div>' : '') +
        '<div class="fields"><label>' + (buyer ? '卖家服务' : '买家履约') +
        '<select name="score" required><option value="">请选择星级</option>' + choices + '</select></label>' +
        (buyer && local ? '<label>商品质量（选填）<select name="productScore"><option value="">暂不评分</option>' + choices + '</select></label>' : '') +
        '</div>' + area('text', local ? '评价内容' : '公开评价') + '<p>评价提交后不可删改。请勿填写私密信息。</p>', '提交评价'];
    }
    case 'reply': {
      const review = s.reviews.find(r => r.id === id);
      const order = review && s.trades.find(t => t.id === review.tradeId);
      if (!canReview(order) || !validReviewMarker(order, review) || peerOf(order, review.author) !== s.did ||
          Object.hasOwn(review, 'pendingUntil') || review.reply != null) {
        return ['暂不可回复', '<p>请刷新并核对交易与评价状态。</p>'];
      }
      return ['回复评价', hidden('reviewId', id) + `<p>${esc(review.text)}${recordBadge(review.offchain, review.id)}</p>`
        + area('text', local ? '回复内容' : '公开回复') + '<p>仅可回复一次，提交后不可修改。</p>', '提交回复'];
    }
  }
}

function dialog(s, type, id, demandId, model, draft) {
  const [title, body, submit, blocked] = content(s, type, id, demandId, model, draft);
  const local = submit && localFeedback(s, type);
  const fee = s.chain && !local && !draft?.importTxId && submit && (['review', 'reply', 'statement'].includes(type) ||
    (!offchainListings(s) && ['list', 'editListing'].includes(type)));
  return `<form data-type="${type === 'respond' ? 'offer' : type}">
    <div class="row"><h2 id="dialog-title">${title}</h2>${action('close', '', icon('close') + '<span class="sr">关闭</span>', 'close')}</div>
    ${submit ? walletIdentity(s) : ''}${body}
    ${local ? '<div class="notice">请在钱包确认签名。' + local + '由社区保存为链下记录，不扣除测试币。' + (type === 'statement' ? '来源声明对访客可见。' : '公开后，已登录用户可查看详情。') + '</div>' : ''}
    ${fee ? row('链上手续费', money(s.chain.lockFee,s.chain)) : ''}
    ${fee && s.chain.team && s.chain.fundingFee != null ?
      '<small>如需先备款，将另收 ' + money(s.chain.fundingFee,s.chain) + '。备款确认后请继续原操作。</small>' : ''}<div class="error" role="alert"></div>
    ${submit ? `<footer>${action('close', '', '取消', 'outline')}<button class="primary"${blocked ? ' disabled' : ''}>${submit}</button></footer>` : ''}</form>`;
}

export { dialog };
