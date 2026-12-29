import test from 'node:test';
import assert from 'node:assert/strict';
import { assess } from '../src/assessment.js';
import { buyerTotal, createCommunity, fits, fitsAsset, matchIssues, prepare, responsesFor } from '../src/community.js';
import { dialog, updateDelivery } from '../src/dialogs.js';
import { reputation } from '../src/reputation.js';
import { resale } from '../src/rights.js';
import { render } from '../src/views.js';

const original = 'sha256:' + 'a'.repeat(64);
const link = 'link-v1:' + 'b'.repeat(64);
const input = 'sha256:' + 'c'.repeat(64);
const result = 'sha256:' + 'd'.repeat(64);
const offer = { actor: 'S', type: 'offer', demandId: 'D', listingId: 'L', price: '200' };
const buy = { ...offer, actor: 'B', type: 'buy' };

function fixture() {
  const listing = { id: 'L', seller: 'S', fingerprint: original, price: '200', mode: 'bundle', delivery: 'key',
    license: 'train', title: '门店客流', summary: '门店客流', level: 'raw' };
  const demand = { id: 'D', buyer: 'B', title: listing.title, summary: listing.summary,
    license: 'train', budget: '200', maxTotal: '230', deliveries: ['key'], expiresAt: Date.now() + 86400000 };
  return { did: 'S', identities: ['S', 'B', 'C'].map(did => ({ did, name: did })), canTransfer: true,
    listings: [listing], assets: [{ ...listing, owner: 'S' }], demands: [demand], trades: [], offers: [],
    statements: [], reviews: [], chain: { minimum: '100', maximum: '400', lockFee: '10', settleFee: '20', commission: '5' } };
}

test('创建、编辑需求和处理旧响应时都拒绝超过 RC2 含费上限的预算', () => {
  const s = fixture(), [d] = s.demands, buyer = { ...s, did: 'B' };
  const cap = '2100000000000000', above = '2100000000000001';
  for (const type of ['demand', 'editDemand']) {
    const command = { ...d, type, actor: 'B', demandId: d.id, maxTotal: cap };
    assert.equal(prepare(buyer, command).post.maxTotal, cap);
    assert.throws(() => prepare(buyer, { ...command, maxTotal: above }), /含费上限不能超过/);
    assert.equal(prepare({ ...buyer, chain: undefined }, { ...command, maxTotal: above }).post.maxTotal, above);
  }
  d.maxTotal = above;
  assert.match(render(buyer, { tab: 'demands' }), /请修改需求/);
  assert.match(render(s, { tab: 'demands' }), /暂不能响应这条需求/);
  assert.doesNotMatch(render(s, { tab: 'demands' }), /data-action="respond"/);
  assert.match(dialog(s, 'respond', 'D'), /暂不能响应这条需求/);
  assert.match(matchIssues(d, { ...s.listings[0], price: undefined }, s.chain, s.did).join(), /含费上限不能超过/);
  assert.throws(() => prepare(s, offer), /含费上限不能超过/);
  s.offers.push({ seller: 'S', listingId: 'L', demandId: 'D' });
  assert.match(render(buyer, { tab: 'demands' }), /重新发布/);
  assert.equal(d.maxTotal, above);
  assert.deepEqual(responsesFor(buyer, d), []);
  assert.throws(() => prepare(buyer, buy), /含费上限不能超过/);
  assert.doesNotMatch(dialog(buyer, 'buy', 'L', 'D'), /创建订单/);
});

test('买家未设预算上限时仍按实际备款费拦截超过全链上限的报价', () => {
  const s = fixture(), [d] = s.demands, [l] = s.listings, buyer = { ...s, did: 'B' };
  delete d.maxTotal;
  s.chain.lockFee = s.chain.settleFee = '50000';
  const price = s.chain.maximum = d.budget = l.price = '2099999999900000';
  s.chain.fundingFee = '1';
  s.offers.push(prepare(s, { ...offer, price }).post);
  const direct = { ...buy, price, demandId: undefined };
  assert.deepEqual(responsesFor(buyer, d), []);
  assert.throws(() => prepare(buyer, direct), /含费总额超出/);
  assert.throws(() => prepare(buyer, { ...buy, price }), /含费总额超出/);
  assert.doesNotMatch(dialog(buyer, 'buy', 'L'), /创建订单/);
  s.chain.fundingFee = '0';
  assert.equal(prepare(buyer, direct).record.amount, price);
  assert.deepEqual(responsesFor(buyer, d), [l]);
  assert.match(dialog(buyer, 'buy', 'L'), /创建订单/);
  s.chain.fundingFee = null;
  assert.deepEqual(responsesFor(s, d), [l]);
  assert.deepEqual(responsesFor(buyer, d), []);
  assert.match(dialog(buyer, 'respond', 'D'), /费用待核实/);
  assert.throws(() => prepare(buyer, { ...buy, price }), /费用待核实/);
});

test('同名同价挂单在双方响应中显示计费方式，长标题不会推走前缀', () => {
  const s = fixture(), [l] = s.listings;
  delete s.chain;
  l.title = '长标题'.repeat(24);
  s.listings.push({ ...l, id: 'L2', mode: 'perUse' });
  const seller = dialog(s, 'respond', 'D');
  for (const [index, mode] of ['整包买断', '按次付费'].entries()) {
    const item = s.listings[index];
    assert.ok(seller.includes('>' + mode + ' · ' + l.title));
    s.offers.push(prepare(s, { ...offer, listingId: item.id }).post);
  }
  const buyer = dialog({ ...s, did: 'B' }, 'respond', 'D');
  for (const mode of ['整包买断', '按次付费']) assert.equal(buyer.split(mode).length, 2);
});

test('需求可选许可与含费上限，报价和接单按最新条件核对，不重复扣除卖家佣金', async () => {
  const s = fixture(), [d] = s.demands, [l] = s.listings;
  const buyer = { ...s, did: 'B' };
  const demand = { ...d, type: 'demand', actor: 'B' };
  const { post } = prepare(buyer, demand);
  assert.equal(post.maxTotal, '230');
  assert.equal(post.license, 'train');
  assert.throws(() => prepare(buyer, { ...demand, maxTotal: '129' }), /含费上限/);
  assert.throws(() => prepare(buyer, { ...demand, license: 'unknown' }), /交易条件/);
  const empty = prepare(buyer, { ...demand, maxTotal: '', license: '' }).post;
  assert.ok(!('license' in empty) && !('maxTotal' in empty));
  assert.equal(fits(d, l, s.chain), true);
  assert.equal(fits(d, l, { ...s.chain, minimum: '201' }), false);
  assert.equal(fits(d, { ...l, mode: 'perUse' }, s.chain), false);
  assert.equal(fits(d, l, { ...s.chain, lockFee: undefined }), false);
  assert.equal(fits({ ...d, maxTotal: '199' }, l), false);
  const api = createCommunity({ snapshot: () => s, board: { read: () => s } });
  assert.deepEqual((await api.read()).demands[0], d);
  l.license = 'use';
  assert.throws(() => prepare(s, offer), /授权用途/);
  l.license = 'train';
  s.offers.push(prepare(s, offer).post);
  assert.deepEqual(responsesFor(buyer, d), [l]);
  assert.match(dialog(buyer, 'respond', d.id), /查看并交易/);
  assert.equal(prepare(buyer, buy).context.demandId, d.id);
  s.chain.lockFee = '11';
  assert.deepEqual(responsesFor(buyer, d), []);
  assert.doesNotMatch(dialog(buyer, 'respond', d.id), /查看并交易/);
  assert.throws(() => prepare(buyer, buy), /含费上限/);
});

test('备款费纳入匹配、最低预算与总支出，只从已响应的需求带入含费上限', () => {
  const s = fixture(), [d] = s.demands, [l] = s.listings;
  const buyer = { ...s, did: 'B' };
  s.chain.fundingFee = '50';
  assert.equal(buyerTotal('200', s.chain), 280n);
  assert.equal(fits(d, l, s.chain), false);
  s.offers.push(prepare(s, offer).post);
  assert.deepEqual(responsesFor(s, d), [l]);
  assert.deepEqual(responsesFor(buyer, d), []);
  assert.throws(() => prepare(buyer, buy), /含费上限/);
  assert.throws(() => prepare(buyer, { ...d, actor: 'B', type: 'demand', maxTotal: '179' }), /0\.0000018 测试币/);
  d.maxTotal = '280';
  assert.deepEqual(prepare(buyer, { ...buy, maxTotal: '999' }).context, { demandId: 'D', maxTotal: '280' });
  assert.deepEqual(prepare(buyer, { ...buy, demandId: null, maxTotal: '999' }).context, {});
  assert.match(dialog(buyer, 'buy', 'L', 'D'), /备款费.*0\.0000005 测试币/);
  assert.match(dialog(buyer, 'buy', 'L', 'D'), /买家锁款总支出.*0\.0000028 测试币/);
  s.chain.fundingFee = null;
  assert.equal(buyerTotal('200', s.chain), null);
  assert.throws(() => prepare(buyer, buy), /费用待核实/);
  assert.throws(() => prepare(buyer, { ...buy, demandId: null }), /费用待核实/);
  assert.doesNotMatch(dialog(buyer, 'buy', 'L'), /创建订单/);
});

test('身份待核暂停依赖身份的写入，不影响浏览和个人资产保存', () => {
  const s = fixture();
  for (const identityStatus of ['conflict', 'pending', 'recovering']) {
    Object.assign(s.chain, { identityStatus, identityNotice: '需核实身份' });
    for (const type of ['offer','list','editListing','withdraw','demand','editDemand','promote','review','reply','statement','retryRecord','buy']) {
      assert.throws(() => prepare(s, { ...offer, type }), /需核实身份/);
    }
    const html = render(s, { tab: 'demands' }) + render(s, { tab: 'plaza' });
    assert.match(html, /需核实身份/);
    assert.match(html, /data-action="tab" data-id="assess"/);
    assert.doesNotMatch(html, /发布需求|发布数据|修改挂单|响应需求/);
    assert.match(dialog(s, 'details', 'L'), /数据详情/);
    assert.doesNotMatch(dialog(s, 'list'), /确认发布/);
    assert.ok(prepare(s, { ...s.assets[0], actor: 'S', type: 'asset' }).existing);
  }
  s.chain.identityStatus = 'active';
  assert.equal(prepare(s, offer).post.type, 'offer');
});

test('链接文本无法作为摘要、质量评估、模型素材或公开抽样内容', async () => {
  const s = fixture(), [l] = s.listings;
  Object.assign(l, { delivery: 'link', fingerprint: link,
    sample: { hash: 'a'.repeat(64), rate: 10, unit: '条', count: 1, total: 10 } });
  const api = createCommunity({ snapshot: () => s, board: { read: () => s, sample: assert.fail } });
  assert.equal((await api.read()).listings[0].sample, undefined);
  await assert.rejects(api.readSample(l.id), /没有可查看/);
  assert.doesNotMatch(dialog(s, 'details', l.id) + render(s, { tab: 'plaza' }), /查看样本/);
  let prompt;
  const r = await assess(s, { asset: { ...l, seller: undefined }, terms: l, llm: 'user-llm',
    checks: new Set(['summary', 'quality']), source: { text: '必须保密的链接文本', extension: 'txt' } },
    assert.fail, undefined, ({ messages }) => {
      prompt = JSON.stringify(messages);
      return { summary: '门店客流概况', quality: '未验证内容质量' };
    });
  assert.ok(prompt);
  assert.doesNotMatch(prompt + JSON.stringify(r), /必须保密/);
  assert.deepEqual(r.quality.metrics, []);
});

test('自动匹配先过滤硬条件，手动指定目标列出全部差异，买家无 AI 也可匹配本人需求', async () => {
  const s = fixture(), [l] = s.listings, [d] = s.demands;
  s.demands.unshift({ ...d, id: 'invalid', license: 'use', maxTotal: '229', budget: '199', buyer: 'C' });
  const check = (extra = {}, did = 'S') => assess({ ...s, did }, {
    asset: l, terms: l, checks: new Set(['match']), ...extra,
  });
  for (const did of ['B', 'S']) assert.deepEqual((await check({}, did)).matches.map(m => m.id), ['D']);
  assert.deepEqual((await check({ targetId: 'invalid' })).matches[0].issues,
    ['授权用途不符', '超出预算', '超出含费上限']);
  d.maxTotal = '220';
  assert.deepEqual((await check({ llm: 'user-llm' })).matches, []);
  assert.ok(fitsAsset(d, l));
  assert.ok(!fitsAsset(d, { fingerprint: link }));
  assert.ok(fitsAsset({ deliveries: ['link'] }, { fingerprint: link }));
});

test('开放链接只能以链接交付，不可抽样、上传原件或附买家输入，同地址转售遵循授权', () => {
  const s = fixture(), [l] = s.listings;
  const publish = { ...l, actor: s.did, type: 'list' };
  assert.throws(() => prepare(s, { ...publish, delivery: 'link' }), /交易条件/);
  l.fingerprint = s.assets[0].fingerprint = link;
  l.delivery = 'link';
  const listing = { ...publish, delivery: 'link', fingerprint: link };
  assert.equal(prepare(s, listing).record.delivery, 'link');
  assert.throws(() => prepare(s, { ...listing, sample: {} }), /原件抽样/);
  assert.throws(() => prepare(s, { ...listing, delivery: 'result' }), /交易条件/);
  const draft = dialog(s, 'list', '', '', null, { asset:s.assets[0] });
  assert.match(draft, /data-sample disabled/);
  assert.doesNotMatch(draft, /value="key"|value="result"|class="assistant"/);
  const elements = { fingerprint: { value: original }, delivery: { value: 'link' } };
  updateDelivery({ elements, querySelector: () => null });
  assert.doesNotMatch(elements.delivery.innerHTML, /value="link"/);
  s.did = 'B';
  assert.throws(() => prepare(s, { ...buy, demandId: null, inputFingerprint: input }), /结果直传/);
  const t = { id: 't', listingId: 'L', buyer: 'B', seller: 'S', amount: '200', txId: 'tx', status: 'ordered',
    delivery: 'link', delivered: false, height: 111, index: 1 };
  s.trades.push(t);
  assert.match(render(s, { tab: 'trades' }), /接收链接/);
  assert.match(render({ ...s, did: 'S' }, { tab: 'trades' }), /发送链接/);
  Object.assign(t, { status: 'confirmed', delivered: true });
  assert.match(render(s, { tab: 'trades' }), /查看链接/);
  assert.equal(resale(s, link).blocked, true);
});

test('结果订单只对双方展示请求和附件指纹，界面随输入签收和结果准备推进', async () => {
  const s = fixture(), [l] = s.listings;
  l.delivery = 'result';
  s.did = 'B';
  const request = { ...buy, demandId: null, inputFingerprint: input, analysis: '<私密要求>', buyerFile: '文件原文' };
  assert.throws(() => prepare(s, { ...request, inputFingerprint: link }), /指纹无效/);
  const { context, record } = prepare(s, request);
  assert.deepEqual(context, { inputFingerprint: input, analysis: '<私密要求>' });
  assert.doesNotMatch(JSON.stringify(record), /私密要求|inputFingerprint|文件原文/);
  assert.match(dialog(s, 'buy', l.id), /name="buyerFile"/);
  const t = { ...record, ...context, id: 'T', network: 'xctest2', status: 'ordered', buyerFile: '文件原文', accountNotice: '账户找回' };
  s.trades.push(t);
  const service = createCommunity({ snapshot: () => s, board: { read: () => s } });
  const card = did => render({ ...s, did }, { tab: 'trades' });
  assert.match(card('B'), /发送输入文件/);
  assert.match(card('S'), /接收输入文件/);
  t.inputReceived = true;
  assert.match(card('B'), /等待结果/);
  assert.match(card('S'), /准备结果/);
  t.resultFingerprint = result;
  assert.match(card('S'), /发送结果/);
  assert.match(card('B'), /接收结果/);
  for (const did of ['B', 'S']) {
    s.did = did;
    const own = await service.read();
    assert.equal(own.trades[0].resultFingerprint, result);
    assert.equal(own.trades[0].inputFingerprint, input);
    assert.equal(own.trades[0].inputReceived, true);
    assert.match(dialog(own, 'trade', t.id), /&lt;私密要求&gt;/);
    assert.match(card(did), /账户找回/);
    assert.doesNotMatch(JSON.stringify(own), /文件原文/);
  }
  s.did = 'C';
  assert.doesNotMatch(JSON.stringify(await service.read()), /私密要求|账户找回|文件原文|inputFingerprint|inputReceived|resultFingerprint/);
  assert.doesNotMatch(dialog(s, 'trade', t.id), /私密要求/);
});

test('结清但未签收、签收后撤单均不能评价、回复或计入信誉', () => {
  const s = fixture();
  const t = { id: 'T', listingId: 'L', buyer: 'B', seller: 'S', amount: '200', txId: 'tx', status: 'confirmed', height: 2, index: 1 };
  s.trades.push(t);
  s.reviews.push({ id: 'R', author: 'B', tradeId: t.id, text: '好', score: 5 });
  const review = { type: 'review', actor: 'S', tradeId: t.id, text: '好', score: 4 };
  const reply = { type: 'reply', actor: 'S', reviewId: 'R', text: '谢谢' };
  const score = () => reputation('S', s.trades, s.reviews).score;
  for (const delivered of [undefined, 'true', false, true]) {
    t.delivered = delivered;
    if (delivered === true) t.status = 'detached';
    assert.throws(() => prepare(s, review), /签收/);
    assert.throws(() => prepare(s, reply), /签收/);
    assert.doesNotMatch(render(s, { tab: 'trades' }), /评价对方|回复评价/);
    assert.equal(score(), 0);
  }
  t.status = 'confirmed';
  assert.equal(score(), 5);
  assert.equal(prepare(s, reply).record.reviewId, 'R');
});

test('本人未决记录仅在未知、撤块时允许按原交易重试，不接收替换内容', async () => {
  const s = fixture(), txId = 'f'.repeat(64);
  const row = { txId, type: 'list', status: 'pending', body: '不得透出' };
  s.pendingRecords = [row];
  const service = createCommunity({ snapshot: () => s, board: { read: () => s }, submit: record => {
    assert.deepEqual(record, { type: 'retryRecord', txId });
    return { status: 'pending', txId };
  } });
  const retry = { actor: 'S', type: 'retryRecord', txId, body: '伪造' };
  const page = async () => render(await service.read(), { tab: 'trades' });
  assert.doesNotMatch(await page(), /retryRecord|不得透出/);
  await assert.rejects(service.execute(retry), /不可重试/);
  for (const status of ['unknown', 'detached']) {
    row.status = status;
    assert.match(await page(), /retryRecord/);
    assert.equal((await service.execute(retry)).txId, txId);
    await assert.rejects(service.execute({ ...retry, txId: '0'.repeat(64) }), /不可重试/);
  }
});
