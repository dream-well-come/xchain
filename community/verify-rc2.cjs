// 两个真正隔离的浏览器上下文，同一笔真实 RC2 测试链订单。仅在新数据目录运行。
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:net');
const { readFile } = require('node:fs/promises');

const click = (root, name) => root.getByRole('button', { name, exact: true }).click();
const dialog = p => p.locator('dialog[open]');
const input = (root, name) => root.locator('[name=' + name + ']');
const next = (p, name) => dialog(p).getByRole('button', { name, exact: true }).waitFor();
const title = '零售交易测试';
// 第 1 条为未公开的标记，第 6 条为 10% 等距抽样的首条记录。
const raw = Buffer.from('门店,月份,金额\nRC2-PRIVATE-ROW,1,3\n' + '1,2,3\n'.repeat(4) +
  '公开门店,2,8\n' + '1,2,3\n'.repeat(88994));

function communityResponse(page, type) {
  return page.waitForResponse(res => res.url().endsWith('/api/community') &&
    res.request().method() === 'POST' && res.request().postDataJSON().type === type);
}

// 成交摘要和携带该摘要的备款交易须能独立核对，且与挂单、锁款和领取编号区分。
function checkTerms(t) {
  const values = [t.listingId, t.termsHash, t.termsTxId, t.lockTxId, t.txId];
  for (const value of values) assert.match(value, /^[0-9a-f]{64}$/);
  assert.equal(new Set(values).size, values.length);
}

async function checkListingForm(page) {
  const text = await dialog(page).innerText();
  assert.match(text, /链下签名/);
  assert.doesNotMatch(text, /链上手续费|等待确认/);
}

async function publish(s, showSample = false) {
  await click(s, '发布数据');
  const setup = dialog(s);
  await setup.locator('[data-source-file]').setInputFiles({ name: 'sales.csv', mimeType: 'text/csv', buffer: raw });
  await setup.locator('[data-source-hash]').waitFor();
  await input(setup, 'title').fill(title);
  await input(setup, 'summary').fill('公开的零售汇总');
  await input(setup, 'price').fill('0.00000078');
  await checkListingForm(s);
  await click(dialog(s), '确认发布');
  await dialog(s).locator('.error').filter({ hasText: /至少/ }).waitFor();
  await input(dialog(s), 'price').fill('0.01');
  const toggle = dialog(s).locator('[data-sample]');
  assert.ok(!await toggle.isChecked());
  assert.equal(await input(dialog(s), 'sampleUrl').count(), 0);
  let preview;
  if (showSample) {
    await toggle.check();
    await input(dialog(s), 'sampleRate').fill('10');
    preview = await dialog(s).locator('.sample-preview pre').filter({ hasText: '公开门店' }).textContent();
    assert.doesNotMatch(preview, /RC2-PRIVATE-ROW/);
    assert.equal(preview.trimEnd().split('\n').length, 8901);
  }
  const listing = communityResponse(s, 'list');
  await click(dialog(s), '确认发布');
  await s.locator('.grid').getByText(title).waitFor();
  const response = await listing;
  const sent = response.request().postDataJSON();
  const receipt = await response.json();
  assert.equal(receipt.status, 'saved');
  assert.match(receipt.listingId, /^[0-9a-f]{64}$/);
  assert.ok(!('txId' in receipt));
  await s.locator('.grid [data-action=editListing][data-id="' + receipt.listingId + '"]').waitFor();
  assert.ok(!('sampleUrl' in sent));
  if (showSample) {
    assert.equal(sent.sample.rate, 10);
    assert.equal(sent.sample.total, 89000);
    assert.equal(sent.sample.count, 8900);
    assert.equal(sent.sample.text, preview);
  } else assert.ok(!('sample' in sent));
  return preview;
}

async function download(b) {
  await click(b, '核验原件');
  const dl = b.waitForEvent('download');
  await dialog(b).getByText('保存到本机').click();
  assert.deepEqual(await readFile(await (await dl).path()), raw);
  await b.keyboard.press('Escape');
  await b.locator('.trade').getByText(/原件已核验/).waitFor();
}

// 在接收端注入一次真实通道中断，留存每次协商时报告的断点。
function interruptFirstBlock() {
  const send = RTCDataChannel.prototype.send;
  window.offsets = [];
  let cut = true;
  RTCDataChannel.prototype.send = function(data) {
    if (typeof data === 'string') {
      const msg = JSON.parse(data);
      if (msg.type === 'offset') window.offsets.push(msg.offset);
      if (cut && msg.type === 'stored' && msg.offset === 524288) {
        cut = false;
        window.interruptedAt = msg.offset;
        return this.close();
      }
    }
    return send.call(this, data);
  };
}

async function openCheckout(p, trade = p.locator('.trade'), timeout = 90000) {
  const ready = trade.filter({ has: p.locator('[data-auto-transfer][data-stage=ready]') });
  await ready.waitFor({ timeout });
  await ready.locator('[data-action=transfer]').click();
  await dialog(p).locator('[data-pay]').waitFor({ timeout });
}

async function freePort() {
  const free = createServer().listen(0, '127.0.0.1');
  await once(free, 'listening');
  const port = String(free.address().port);
  await new Promise(resolve => free.close(resolve));
  return port;
}

async function run(test, port, demo = false) {
  process.env.PORT = process.env.RC2_TEST_PORT || port || await freePort();
  process.env.ICE_SERVERS = '[]';
  const { serveDemo } = await import('./demo/server.js');
  const { createHost } = await import('./rc2/server.mjs');
  const host = demo ? (await import('./demo/adapter.js')).createDemo() : await createHost({ isolated: process.argv[2] });
  const server = serveDemo(host);
  const url = 'http://127.0.0.1:' + process.env.PORT;
  let browser;
  const errors = [];
  try {
    await once(server, 'listening');
    browser = await chromium.launch(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: 'chrome' });
    async function page(name, mobile = false) {
      const p = await browser.newPage(mobile ? { viewport: { width: 390, height: 840 } } : {});
      p.setDefaultTimeout(15000);
      p.on('pageerror', e => errors.push(e.message));
      p.on('request', req => {
        const payload = req.url() + (req.postData() || '');
        if (/RC2-PRIVATE-ROW|"(?:code|privateKey)"\s*:/.test(payload)) errors.push('请求中发现未公开原文、接收码或私钥');
      });
      p.on('response', res => { if (res.status() >= 400 && res.url().includes('/api/')) errors.push(res.url()); });
      await p.goto(url);
      await p.locator('.switch select').waitFor();
      if (name) {
        await p.locator('.switch select').selectOption({ label: name });
        await p.locator('.account').getByText(name).waitFor({ state: 'attached' });
      }
      return p;
    }
    const result = await test({ page, service: demo ? host.forUser() : await host.forRequest({}) });
    assert.deepEqual(errors, []);
    console.log(demo ? '演示浏览器通过' : 'RC2 浏览器通过', JSON.stringify(result));
  } catch (error) {
    for (const context of browser?.contexts() || []) for (const p of context.pages()) {
      console.error(await p.locator('dialog[open] .error, .transfer-status, .empty, dialog[open] button, [data-auto-transfer]').allTextContents());
    }
    throw error;
  } finally {
    if (errors.length) console.error(errors);
    await browser?.close();
    server.close();
    host.close();
  }
}

async function verify({ page, service }) {
  const s = await page(), b = await page('测试买家', true);
  const startHeight = (await service.read()).chain.height;
  const custody = [];
  s.on('request', req => {
    if (req.method() !== 'POST' || !req.url().endsWith('/api/transfer')) return;
    const body = req.postDataJSON();
    if (body.action === 'custodyKey') custody.push('key');
    if (body.action === 'seal') custody.push(!('secret' in body) &&
      /^04[0-9a-f]{248}$/.test(body.envelope) ? 'encrypted' : 'invalid');
  });
  await click(b, '需求广场');
  await click(b, '发布需求');
  await input(dialog(b), 'title').fill('求零售数据');
  await input(dialog(b), 'summary').fill('需要销售统计');
  await input(dialog(b), 'budget').fill('0.01');
  await click(dialog(b), '发布需求');
  await b.locator('.grid').getByText('求零售数据').waitFor();

  await click(b, '修改需求');
  await input(dialog(b), 'budget').fill('0.0105');
  await input(dialog(b), 'maxTotal').fill('0.0115');
  await click(dialog(b), '保存修改');
  await b.locator('.grid').getByText('0.0105 测试币').waitFor();
  const preview = await publish(s, true);
  const before = (await service.read()).listings[0];
  await click(s, '修改挂单');
  await checkListingForm(s);
  assert.equal(await input(dialog(s),'sampleRate').inputValue(),'10');
  await input(dialog(s),'summary').fill('修订后的零售汇总');
  await click(dialog(s),'保存修改');
  await s.locator('.grid').getByText('修订后的零售汇总').waitFor();
  const revised = (await service.read()).listings[0];
  assert.equal((await service.readSample(revised.id)).text,preview);
  await click(s,'修改挂单');
  await dialog(s).locator('[data-sample]').uncheck();
  await click(dialog(s),'保存修改');
  await dialog(s).waitFor({state:'hidden'});
  await s.locator('.page:not([inert]) .grid [data-action=editListing]').waitFor();
  const removed = (await service.read()).listings[0];
  assert.ok(!removed.sample);
  await assert.rejects(service.readSample(removed.id));
  await click(s,'修改挂单');
  await dialog(s).locator('[data-sample]').check();
  await input(dialog(s),'sampleRate').fill('10');
  await dialog(s).locator('.sample-preview pre').waitFor();
  await click(dialog(s),'保存修改');
  await s.locator('.page:not([inert]) .grid [data-action=sample]').waitFor();
  const updated = (await service.read()).listings;
  assert.equal(updated.length,1);
  assert.equal(new Set([before.id, revised.id, removed.id, updated[0].id]).size, 4);
  assert.ok(updated[0].offchain);
  assert.equal(updated[0].publishedAt,before.publishedAt);
  assert.equal(updated[0].fingerprint,before.fingerprint);
  assert.equal((await service.readSample(updated[0].id)).text,preview);
  await assert.rejects(service.readSample(before.id));
  // 独立撤销同一资产的另一份挂单，不影响原件及已发布的样本。
  await s.locator('.bar [data-action=list]').click();
  await dialog(s).locator('[data-source-file]').setInputFiles({ name:'sales.csv', mimeType:'text/csv', buffer:raw });
  await dialog(s).getByText(/已关联同指纹资产/).waitFor();
  await input(dialog(s), 'title').fill('临时出售');
  await input(dialog(s), 'summary').fill('同一份公开零售汇总');
  await input(dialog(s), 'price').fill('0.011');
  await click(dialog(s), '确认发布');
  const extra = s.locator('.grid .card').filter({ hasText:'临时出售' });
  await click(extra, '撤销挂单');
  const id = await input(dialog(s), 'listingId').inputValue();
  await click(dialog(s), '取消');
  await click(extra, '撤销挂单');
  const withdrawal = communityResponse(s, 'withdraw');
  await click(dialog(s), '确认撤销');
  assert.deepEqual(await (await withdrawal).json(), { status:'withdrawn', listingId:id });
  await extra.waitFor({ state:'hidden' });
  const after = await service.read();
  assert.equal(after.chain.height, startHeight);
  assert.deepEqual(after.pendingRecords, []);
  assert.deepEqual(after.listings.filter(l => l.active).map(l => l.id), [updated[0].id]);
  assert.equal((await service.readSample(updated[0].id)).text,preview);
  console.log('需求修改、链下挂单发布换版和撤销均未推进链高，旧版失效，保留原时间、指纹及样本');
  await click(b, '数据广场');
  const card = b.locator('.grid .card').filter({ hasText: title });
  await card.waitFor();
  assert.equal(await card.getByRole('button', { name:'撤销挂单' }).count(), 0);
  for (const source of [card, dialog(b)]) {
    if (source !== card) await click(card, title);
    await source.locator('button[data-action=sample]').click();
    assert.equal(await dialog(b).locator('pre.sample-content').textContent(), preview);
    assert.ok(await dialog(b).evaluate(el => el.scrollWidth <= el.clientWidth));
    await b.keyboard.press('Escape');
  }
  await b.keyboard.press('Escape');
  await click(b, '需求广场');
  await click(s, '需求广场');
  await click(s, '响应需求');
  await click(dialog(s), '提交响应');
  await s.locator('.grid').getByText('已响应').waitFor();
  await assert.rejects(service.execute({ type:'withdraw', actor:after.did, listingId:updated[0].id }), /响应/);
  await b.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await b.locator('[data-action=owner][data-id=mine] .notice-count').filter({ hasText: /^1$/ }).waitFor();
  assert.equal(await b.locator('nav [data-id=demands] .notice-count').innerText(), '1');
  await click(b, '查看响应 (1)');
  await dialog(b).getByRole('button', { name: '查看并交易' }).waitFor();
  assert.equal(await b.locator('.notice-count').count(), 0);
  await click(dialog(b), '查看并交易');
  const evidence = dialog(b).locator('[data-evidence]');
  assert.match(await evidence.innerText(), /锁款前[\s\S]*公开样本[\s\S]*领取结清后[\s\S]*挂单指纹/);
  assert.doesNotMatch(await evidence.innerText(), /已核对密文/);
  await click(dialog(b), '创建订单');
  await b.locator('.trade').waitFor();
  assert.equal(await dialog(b).count(), 0);
  await s.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await s.locator('nav [data-id=trades] .notice-count').filter({ hasText: /^1$/ }).waitFor();
  await click(s, '我的交易');
  await s.locator('.page:not([inert]) .trade').first().waitFor();
  assert.equal(await s.locator('.notice-count').count(), 0);
  assert.equal(await dialog(s).locator('[name=code],[name=preview]').count(), 0);
  await openCheckout(b);
  assert.doesNotMatch(await dialog(b).innerText(), /接收码/);
  await next(b, '确认锁款');
  assert.match(await dialog(b).innerText(), /未完整验包/);
  assert.match(await evidence.innerText(), /已核对密文[\s\S]*领取结清后 · 待核验/);
  for (const [width, height] of [[1440, 1000], [390, 840]]) {
    await b.setViewportSize({ width, height });
    const [first, second] = await evidence.locator('.note').evaluateAll(cards =>
      cards.map(el => ({ top: el.offsetTop, left: el.offsetLeft })));
    assert.ok(width > 700 ? first.top === second.top && first.left < second.left
      : first.top < second.top && first.left === second.left);
    assert.ok(await dialog(b).evaluate(el => el.scrollWidth <= el.clientWidth));
    if (process.env.EVIDENCE_SCREENSHOTS) {
      await dialog(b).evaluate(el => { el.scrollTop = 0; });
      await dialog(b).screenshot({ path: process.env.EVIDENCE_SCREENSHOTS + '/checkout-' + width + '.png' });
    }
  }
  await dialog(b).getByText('查看密文摘要和待核验指纹').click();
  const codes = await dialog(b).locator('details code').allTextContents();
  assert.equal(codes.length, 2);
  assert.match(codes[0], /^[0-9a-f]{64}$/);
  assert.equal(codes[1], updated[0].fingerprint);
  assert.ok(await dialog(b).evaluate(el => el.scrollWidth <= el.clientWidth));
  console.log('下单与锁款前核验范围、密文摘要、预期原件指纹、桌面并列与窄屏分行布局通过');
  const confirmation = await dialog(b).innerText();
  for (const field of ['领取方','退款签字方','退款原址','原址控制人','备款费','0.011 测试币','0.0115 测试币']) {
    assert.ok(confirmation.includes(field), field);
  }
  assert.doesNotMatch(await dialog(b).innerText(), /随机抽样|没有抽样片段/);
  await dialog(b).locator('button[data-action=sample]').click();
  assert.equal(await dialog(b).locator('pre.sample-content').textContent(), preview);
  await b.keyboard.press('Escape');
  await next(b, '确认锁款');
  const ready = await service.read();
  assert.equal(ready.chain.height, startHeight);
  const intent = ready.trades[0];
  assert.deepEqual(custody, ['key', 'encrypted']);
  assert.equal(intent.listingId,updated[0].id);
  assert.ok(intent.status === 'ordered' && !intent.txId && !intent.lockTxId && !intent.termsTxId && !intent.delivered);
  assert.ok(await dialog(b).evaluate(el => el.scrollWidth <= el.clientWidth));
  await s.locator('.trade').getByText(/已发送/).first().waitFor();
  assert.equal(await dialog(s).count(), 0);
  await s.close();
  await b.reload();
  await click(b, '我的交易');
  await openCheckout(b);
  await next(b, '确认锁款');
  assert.deepEqual(await dialog(b).locator('details code').allTextContents(), codes);
  await click(dialog(b), '确认锁款');
  await dialog(b).getByText(/领取交易已确认/).waitFor();
  await click(dialog(b), '返回交易');
  await b.getByText(/货款已结清/).waitFor();
  const settled = (await service.read()).trades[0];
  assert.ok(settled.id === intent.id && settled.status === 'confirmed' && !settled.delivered);
  checkTerms(settled);
  await click(b, '交易详情');
  for (const field of ['termsHash', 'termsTxId', 'txId']) {
    await dialog(b).getByText(settled[field], { exact: true }).waitFor();
  }
  assert.match(await evidence.innerText(), /领取结清后/);
  assert.doesNotMatch(await evidence.innerText(), /已核对密文|已核验签收/);
  const saved = b.waitForEvent('download');
  await dialog(b).getByText('下载对账记录').click();
  const record = JSON.parse(await readFile(await (await saved).path(), 'utf8'));
  for (const field of ['termsHash', 'termsTxId', 'txId']) assert.equal(record[field], settled[field]);
  assert.equal(record.delivered, false);
  assert.equal(record.claimHistory[0].txId, settled.txId);
  assert.equal(record.claimHistory[0].blockHash, settled.blockHash);
  assert.equal(await b.getByRole('button', { name: '评价对方' }).count(), 0);
  assert.doesNotMatch(JSON.stringify(record), /analysis|fingerprint|secret|privateKey|signature|cookie/i);
  assert.ok(await dialog(b).evaluate(el => el.scrollWidth <= el.clientWidth));
  await b.keyboard.press('Escape');
  await download(b);
  await click(b, '交易详情');
  await click(dialog(b), '核验本机副本');
  await dialog(b).getByText(/本机副本可解密/).waitFor();
  await b.keyboard.press('Escape');
  await click(b, '评价对方');
  await input(dialog(b), 'score').selectOption('5');
  await input(dialog(b), 'text').fill('已收到完整资料');
  await click(dialog(b), '提交评价');
  await b.locator('.trade').getByText('已收到完整资料').waitFor();
  const state = await service.read();
  const t = state.trades[0];
  assert.ok(t.demandId && t.delivered && t.settlement === 'claimed' && t.lockTxId !== t.txId);
  assert.equal(t.height, t.lockHeight + 6);
  assert.ok(!/secret|factorHash|sellerKey|signature|privateKey|cookie/i.test(JSON.stringify(state)));
  assert.equal(state.reviews[0].tradeId, t.id);
  return { size: raw.length, lock: t.lockHeight, claim: t.height,
    termsTxId: t.termsTxId, lockTxId: t.lockTxId, claimTxId: t.txId, review: state.reviews[0].id };
}

module.exports = { run, click, dialog, input, next, raw, publish, download, checkTerms, openCheckout, interruptFirstBlock, freePort };
if (require.main === module) run(verify).catch(e => { console.error(e); process.exitCode = 1; });
