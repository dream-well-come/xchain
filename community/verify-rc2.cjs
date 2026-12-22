// 两个真正隔离的浏览器上下文，同一笔真实 RC2 测试链订单。仅在新数据目录运行。
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readFile } = require('node:fs/promises');

const click = (root, name) => root.getByRole('button', { name, exact: true }).click();
const dialog = p => p.locator('dialog[open]');
const input = (root, name) => root.locator('[name=' + name + ']');
const next = (p, name) => dialog(p).getByRole('button', { name, exact: true }).waitFor();
const title = '零售交易测试';
// 第 1 条为未公开的标记，第 6 条为 10% 等距抽样的首条记录。
const raw = Buffer.from('门店,月份,金额\nRC2-PRIVATE-ROW,1,3\n' + '1,2,3\n'.repeat(4) +
  '公开门店,2,8\n' + '1,2,3\n'.repeat(88994));

async function publish(s, showSample = false) {
  await click(s, '数据评估');
  const setup = s.locator('.workspace');
  await input(setup, 'kind').selectOption('file');
  await input(setup, 'files').setInputFiles({ name: 'sales.csv', mimeType: 'text/csv', buffer: raw });
  await s.locator('.file-info small[title]').waitFor();
  await input(setup, 'title').fill(title);
  await input(setup, 'description').fill('公开的零售汇总');
  await input(setup, 'price').fill('78');
  await click(s, '去社区发布');
  await click(dialog(s), '确认发布');
  await dialog(s).locator('.error').filter({ hasText: /至少/ }).waitFor();
  await input(dialog(s), 'price').fill('1000000');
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
  const listing = s.waitForRequest(r => r.url().endsWith('/api/community') &&
    r.method() === 'POST' && r.postDataJSON().type === 'list');
  await click(dialog(s), '确认发布');
  await s.locator('.grid').getByText(title).waitFor();
  const sent = (await listing).postDataJSON();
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

async function run(test, port, demo = false) {
  process.env.PORT = process.env.RC2_TEST_PORT || port;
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
    browser = await chromium.launch({ channel: 'chrome' });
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
      console.error(await p.locator('dialog[open] .error, .transfer-status, .empty, dialog[open] button').allTextContents());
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
  await input(dialog(b), 'budget').fill('1000000');
  await click(dialog(b), '发布需求');
  await b.locator('.grid').getByText('求零售数据').waitFor();

  await click(b, '修改需求');
  await input(dialog(b), 'budget').fill('1050000');
  await input(dialog(b), 'maxTotal').fill('1150000');
  await click(dialog(b), '保存修改');
  await b.locator('.grid').getByText('1,050,000').waitFor();
  const preview = await publish(s, true);
  const before = (await service.read()).listings[0];
  await click(s, '修改挂单');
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
  assert.notEqual(updated[0].id,before.id);
  assert.equal(updated[0].publishedAt,before.publishedAt);
  assert.equal(updated[0].fingerprint,before.fingerprint);
  assert.equal((await service.readSample(updated[0].id)).text,preview);
  await assert.rejects(service.readSample(before.id));
  console.log('需求更新和链上挂单换版通过，保留原时间、指纹，公开样本保留、取消和重新抽取通过，旧版已不可用');
  await click(b, '数据广场');
  const card = b.locator('.grid .card').filter({ hasText: title });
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
  await b.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await b.locator('[data-action=owner][data-id=mine] .notice-count').filter({ hasText: /^1$/ }).waitFor();
  assert.equal(await b.locator('nav [data-id=demands] .notice-count').innerText(), '1');
  await click(b, '查看响应 (1)');
  assert.equal(await b.locator('.notice-count').count(), 0);
  await click(dialog(b), '查看并交易');
  await click(dialog(b), '创建订单');
  await click(b, '接收数据');
  await click(dialog(b), '开始接收');
  assert.doesNotMatch(await dialog(b).innerText(), /接收码/);
  await s.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await s.locator('nav [data-id=trades] .notice-count').filter({ hasText: /^1$/ }).waitFor();
  await click(s, '我的交易');
  await click(s, '发送数据');
  assert.equal(await s.locator('.notice-count').count(), 0);
  assert.equal(await dialog(s).locator('[name=code],[name=preview]').count(), 0);
  await click(dialog(s), '连接并发送');
  await next(b, '确认锁款');
  assert.match(await dialog(b).innerText(), /未完整验包/);
  const confirmation = await dialog(b).innerText();
  for (const field of ['领取方','退款签字方','退款原址','原址控制人','备款费','1,100,000','1,150,000']) {
    assert.ok(confirmation.includes(field), field);
  }
  assert.doesNotMatch(await dialog(b).innerText(), /随机抽样|没有抽样片段/);
  await dialog(b).locator('button[data-action=sample]').click();
  assert.equal(await dialog(b).locator('pre.sample-content').textContent(), preview);
  await b.keyboard.press('Escape');
  await next(b, '确认锁款');
  const intent = (await service.read()).trades[0];
  assert.deepEqual(custody, ['key', 'encrypted']);
  assert.equal(intent.listingId,updated[0].id);
  assert.ok(intent.status === 'ordered' && !intent.txId && !intent.lockTxId && !intent.delivered);
  assert.ok(await dialog(b).evaluate(el => el.scrollWidth <= el.clientWidth));
  await dialog(s).getByText(/可下线/).waitFor();
  await s.close();
  await b.reload();
  await click(b, '我的交易');
  await click(b, '接收数据');
  await click(dialog(b), '确认锁款');
  await dialog(b).getByText(/领取交易已确认/).waitFor();
  await click(dialog(b), '返回交易');
  await b.getByText(/货款已结清/).waitFor();
  const settled = (await service.read()).trades[0];
  assert.ok(settled.id === intent.id && settled.status === 'confirmed' && !settled.delivered);
  await click(b, '交易详情');
  await dialog(b).getByText(settled.txId, { exact: true }).waitFor();
  const saved = b.waitForEvent('download');
  await dialog(b).getByText('下载对账记录').click();
  const record = JSON.parse(await readFile(await (await saved).path(), 'utf8'));
  assert.equal(record.txId, settled.txId);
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
    lockTxId: t.lockTxId, claimTxId: t.txId, review: state.reviews[0].id };
}

module.exports = { run, click, dialog, input, next, raw, publish, download };
if (require.main === module) run(verify, '4198').catch(e => { console.error(e); process.exitCode = 1; });
