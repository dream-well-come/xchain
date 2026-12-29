const { openAssessment } = require('./verify-workspace.cjs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { createHash } = require('node:crypto');
const { join } = require('node:path');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');

// 切断推理资源、隔离社区写入，远程文件使用固定响应，无需外网。
async function verify() {
  const { createDemo } = await import('./demo/adapter.js');
  const demo = createDemo();
  const browser = await chromium.launch({ channel: 'chrome' });
  const dir = mkdtempSync(join(tmpdir(), 'ds-folder-'));
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(9000);
    const origin = 'http://127.0.0.1:' + (process.env.PORT || 4173);
    const errors = [], posts = [], blocked = [], links = [];
    let vectorModels = [];
    page.on('pageerror', e => errors.push(e.message));
    const ai = /\/models\/|\/src\/(?:ai|encoder)\.js$/;
    await page.route(ai, route => {
      blocked.push(route.request().url());
      return route.abort();
    });
    await page.route(/^https:/, route => {
      links.push(route.request().url());
      return route.fulfill({ headers: { 'Access-Control-Allow-Origin': origin },
        contentType: 'text/csv', body: '门店,评价\n秘密样本,5' });
    });
    await page.route('**/api/presence', route => route.fulfill({ json: {} }));
    await page.route('**/api/community', async route => {
      const req = route.request(), api = demo.forUser(req.headers()['x-demo-did']);
      if (req.method() === 'GET') return route.fulfill({ json: { ...await api.read(), vectorModels } });
      const data = req.postDataJSON();
      posts.push(data);
      return route.fulfill({ json: await api.execute(data) });
    });
    const el = s => page.locator(s);
    const modal = el('dialog[open]'), report = el('.results');
    const field = name => el('.workspace [name=' + name + ']');
    const click = (name, root = page) => root.getByRole('button', { name, exact: true }).click();
    const demandTitle = '华东便利店全年销售数据', listingTitle = '华东便利店销售明细';
    const card = title => el('.grid .card').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
    const checkDetails = async root => {
      await click(listingTitle, root);
      await modal.getByRole('heading', { name: '数据详情', exact: true }).waitFor();
      assert.match(await modal.innerText(), /数据指纹/);
      assert.ok((await modal.innerText()).includes(posts[0].fingerprint));
      assert.equal(await modal.getByRole('button', { name: /发起交易|查看并交易|评估和匹配|数据评估/ }).count(), 0);
      await click('关闭', modal);
    };
    const evaluate = async () => {
      await click('开始评估');
      await report.locator('[data-progress]').waitFor({ state: 'hidden' });
    };
    const submit = async () => {
      await modal.locator('footer .primary').click();
      await modal.waitFor({ state: 'hidden' });
      await el('.page:not([inert])').waitFor();
    };
    const switchTo = async did => {
      await el('.switch select').selectOption('did:demo:' + did);
      await el('.account[data-id="did:demo:' + did + '"]').waitFor();
    };
    await page.goto(origin);
    await click('需求广场');
    // 本人没有符合目标预算的挂单，从发布弹窗转入评估也应保留原需求。
    await click('响应需求', card('商圈客流原始数据'));
    await click('发布数据', modal);
    await modal.locator('[data-source-file]').waitFor();
    await click('选择新文件或评估数据', modal);
    assert.equal(await field('target').inputValue(), 'd3');
    await click('返回需求广场');
    assert.deepEqual(posts, []);
    const demandCard = card(demandTitle);
    await demandCard.waitFor();
    assert.equal(await demandCard.getByRole('button', { name: demandTitle }).count(), 0);
    await demandCard.getByRole('button', { name: '响应需求' }).waitFor();
    await click('数据评估', demandCard);
    assert.equal(await field('target').inputValue(), 'd1');
    await field('kind').selectOption('file');
    const body = '门店,销售额,手机号\n秘密样本,123,13812345678\n秘密样本,123,13812345678';
    await field('files').setInputFiles({ name: '秘密文件名.csv', mimeType: 'text/csv', buffer: Buffer.from(body) });
    await el('.file-info').getByText(/sha256/).waitFor();
    await field('title').fill(listingTitle);
    await field('price').fill('0.00001501');
    await click('全选 / 清空');
    await el('input[value=quality]').check();
    await evaluate();
    assert.match(await report.innerText(), /50.0%/);
    assert.doesNotMatch(await report.innerText(), /市场参考|需求匹配|敏感检查|标签|摘要/);
    await click('全选 / 清空');
    await click('全选 / 清空');
    await evaluate();
    await report.getByText('超出预算').waitFor();
    await field('price').fill('0.000011');
    await evaluate();
    const result = await report.innerText();
    assert.match(result, /疑似/);
    assert.match(result, /0\.0000124 测试币/);
    assert.doesNotMatch(result, /秘密|13812345678/);
    await click('填入标签');
    await click('填入数据说明');
    await click('将质量指标附入说明');
    await evaluate();
    assert.deepEqual(posts, []);
    await click('发布后响应');
    assert.equal(await modal.locator('[name=price]').inputValue(), '0.000011');
    await modal.locator('[name=price]').fill('0.00001501');
    await click('确认发布', modal);
    await modal.getByText(/无法响应目标需求/).waitFor();
    assert.deepEqual(posts, []);
    await modal.locator('[name=price]').fill('0.000011');
    await click('确认发布', modal);
    await modal.locator('[name=listingId]').waitFor();
    assert.deepEqual(posts.map(p => p.type), ['asset', 'list']);
    assert.equal(posts[0].fingerprint, 'sha256:' + createHash('sha256').update(body).digest('hex'));
    assert.deepEqual(posts[0].tags, ['华东']);
    assert.match(posts[1].summary, /^包含字段 门店、销售额。\n卖家自测 · CSV 2 条，.*重复率 50.0%/);
    await submit();
    assert.equal(posts[2].demandId, 'd1');
    // 再补一份报价，确保评估和交易不会误用列表第一条。
    const lin = 'did:demo:lin';
    await demo.forUser(lin).execute({ type: 'offer', actor: lin, demandId: 'd1', listingId: 'l1', price: '1240' });
    await switchTo('lab');
    await checkDetails(card(listingTitle));
    await card(listingTitle).getByRole('button', { name: '发起交易' }).waitFor();
    await click('评估和匹配', card(listingTitle));
    assert.equal(await field('title').inputValue(), listingTitle);
    await field('target').selectOption('d1');
    await evaluate();
    assert.match(await report.innerText(), /没有原始文件/);
    assert.match(await report.innerText(), /需求关键词覆盖/);
    await field('target').selectOption('manual');
    await field('query').fill('仅本机需求 华东销售 预算 0.00001 测试币');
    await evaluate();
    assert.match(await report.innerText(), /不符合价格条件/);
    await click('返回数据广场');
    await card(listingTitle).waitFor();
    await click('需求广场');
    await click('零售', el('.chips'));
    await click('查看响应 (2)', demandCard);
    const quote = modal.locator('.note').filter({ has: page.getByRole('button', { name: listingTitle, exact: true }) });
    await checkDetails(quote);
    await click('查看并交易', quote);
    await modal.locator('.seller').click();
    await page.keyboard.press('Escape');
    assert.equal(await modal.locator('[name=listingId]').inputValue(), posts[2].listingId);
    await click('取消', modal);
    await click('数据评估', quote);
    assert.equal(await field('kind').inputValue(), 'listing');
    assert.equal(await field('title').inputValue(), listingTitle);
    assert.equal(await field('price').inputValue(), '0.000011');
    assert.equal(await field('target').inputValue(), 'd1');
    for (const key of ['kind', 'record', 'target']) assert.ok(await field(key).isDisabled());
    await click('返回响应列表');
    await quote.waitFor();
    assert.equal(await modal.locator('.note').count(), 2);
    assert.equal(await el('.selected-tag').innerText(), '零售');
    await click('数据评估', quote);
    await evaluate();
    await report.getByText(/需求关键词覆盖/).waitFor();
    assert.ok((await report.innerText()).includes(demandTitle));
    assert.doesNotMatch(await report.innerText(), /买卖身份相同/);
    await click('查看并交易', el('.workspace'));
    assert.equal(await modal.locator('[name=listingId]').inputValue(), posts[2].listingId);
    assert.equal(await modal.locator('[name=demandId]').inputValue(), 'd1');
    assert.equal(posts.length, 3);
    await submit();
    assert.equal(posts[3].listingId, posts[2].listingId);
    assert.equal(posts[3].demandId, 'd1');
    await checkDetails(el('.trade').first());
    await switchTo('alex');
    await checkDetails(el('.trade').first());
    // 双端真实交付由 verify-transfer.cjs 使用两个独立浏览器上下文验证。
    await click('发送数据', el('.trade').first());
    await modal.getByRole('button', { name: '连接并发送' }).waitFor();
    assert.equal(await modal.locator('[name=code]').count(), 0);
    assert.equal(await modal.locator('[type=file]').count(), 0);
    await click('关闭', modal);
    assert.match(await el('.trade').first().innerText(), /待传输密文/);
    console.log('广场卡片、响应评估、原报价下单、买卖双方交易标题、本机加密副本及未签收保护通过');

    await openAssessment(page);
    for (const [kind, url] of [['repo', 'https://github.com/user/data/blob/main/reviews.csv'],
      ['cloud', 'https://cloud.example.org/reviews.csv?key=PRIVATE']]) {
      await field('kind').selectOption(kind);
      await field('url').fill(url);
      await click('读取');
      await el('.file-info').getByText(/sha256/).waitFor();
      await evaluate();
      assert.match(await report.innerText(), /CSV · 1 条/);
    }
    assert.deepEqual(links, ['https://raw.githubusercontent.com/user/data/main/reviews.csv',
      'https://cloud.example.org/reviews.csv?key=PRIVATE']);
    await field('url').fill('http://127.0.0.1/file');
    await click('读取');
    await el('.setup [role=alert]').filter({ hasText: /HTTPS/ }).waitFor();
    assert.equal(await el('.publish button').count(), 0);
    writeFileSync(join(dir, 'first.txt'), '另一份文件');
    writeFileSync(join(dir, 'chosen.txt'), '秘密样本 2');
    await field('kind').selectOption('folder');
    await field('files').setInputFiles(dir);
    const index = await field('member').locator('option').filter({ hasText: 'chosen.txt' }).getAttribute('value');
    await field('member').selectOption(index);
    await el('.file-info').getByText(/sha256/).waitFor();
    await click('全选 / 清空');
    assert.ok(await el('.run button').isDisabled());
    await field('title').fill('手写标题');
    await field('description').fill('手写说明');
    await field('price').fill('0.00000001');
    await click('去社区发布');
    await submit();
    assert.equal(posts.at(-1).fingerprint, 'sha256:' + createHash('sha256').update('秘密样本 2').digest('hex'));
    assert.doesNotMatch(JSON.stringify(posts), /秘密|13812345678|PRIVATE|https:|仅本机|chosen|报告|checks|model/);
    assert.deepEqual(blocked, []);
    console.log('两种链接读取、链接失效、文件夹单选、全部跳过发布、请求白名单通过');

    vectorModels = ['bge-small-zh-v1.5', 'multilingual-e5-small'];
    await openAssessment(page);
    await field('model').selectOption('bge-small-zh-v1.5');
    await evaluate();
    await report.getByText(/AI 不可用/).waitFor();
    assert.ok(blocked.length);
    await page.unroute(ai);
    await page.reload();
    await page.evaluate(() => {
      window.Worker = class {
        postMessage() { window.started = true; }
        terminate() { window.ended = true; }
      };
    });
    await openAssessment(page);
    await field('model').selectOption('multilingual-e5-small');
    // 这里故意让 Worker 永远不回复。检查仍在计算时基础报告和发布入口可用。
    await click('开始评估');
    await page.waitForFunction(() => window.started);
    await report.getByText('基础结果 · AI 计算中', { exact: true }).waitFor();
    assert.match(await report.innerText(), /基础结果/);
    await click('去社区发布');
    await modal.waitFor();
    await page.keyboard.press('Escape');
    await field('record').selectOption('1');
    await page.waitForFunction(() => window.ended);
    assert.doesNotMatch(await report.innerText(), /基础结果|需求匹配/);
    await field('model').selectOption('');
    await evaluate();
    for (const width of [1024, 810, 390, 320]) {
      await page.setViewportSize({ width, height: 850 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    assert.deepEqual(errors, []);
    console.log('AI 缺失回退、推理卡住时可发布、切换数据清除旧报告、移动端通过');
  } finally {
    await browser.close();
    demo.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
