const { openAssessment, marketTab } = require('./verify-workspace.cjs');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { chromium } = require('playwright');

// 每次独立的交易快照和推理应答，不访问真实 Ollama 或 llama.cpp 服务。
async function verify() {
  const { createDemo } = await import('./demo/adapter.js');
  const { fixtures } = await import('./demo/fixtures.js');
  const seed = fixtures(), lab = 'did:demo:lab';
  const expensive = seed.listings[0].title;
  const original = Buffer.from('门店,销售额\n甲,500');
  seed.assets[0].fingerprint = seed.listings[0].fingerprint = seed.statements[0].fingerprint =
    'sha256:' + createHash('sha256').update(original).digest('hex');
  const resale = { ...seed.listings[0], seller: lab, id: 'restricted', title: '已购买的销售明细' };
  seed.assets.push({ ...seed.assets[0], owner: lab, title: resale.title });
  seed.listings.push(resale);
  const demo = createDemo(seed);
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const origin = 'http://127.0.0.1:' + (process.env.PORT || 4173);
    const endpoint = 'http://127.0.0.1:11434/api/chat';
    const bundledEndpoint = 'http://127.0.0.1:18081/v1/chat/completions';
    const page = await browser.newPage();
    page.setDefaultTimeout(9000);
    const errors = [], writes = [], calls = [];
    let pending, fail = false;
    const started = Promise.withResolvers();
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', async route => {
      const req = route.request();
      const bundled = req.url() === bundledEndpoint;
      if (bundled || req.url() === endpoint) {
        const headers = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'content-type',
          'Access-Control-Allow-Methods': 'POST, OPTIONS' };
        if (req.method() === 'OPTIONS') return route.fulfill({ headers, status: 204 });
        const body = req.postDataJSON();
        calls.push(body);
        if (fail) return route.fulfill({ headers, status: 503, json: {} });
        const gate = pending;
        if (gate) {
          started.resolve();
          await gate.promise;
        }
        const schema = bundled ? body.response_format.json_schema.schema : body.format;
        const answer = Object.fromEntries(schema.required.map(k => [k, /^C\d+$/.test(k)
          ? { fit: '部分符合', reason: '有月度销售额', gap: '请核对覆盖月份' }
          : gate ? '过时的解读' : '模型建议-' + k]));
        const message = { content: JSON.stringify(answer) };
        return route.fulfill({ headers, json: bundled ? { choices: [{ message }] } : { message } });
      }
      if (!req.url().startsWith(origin + '/')) {
        errors.push('意外外部请求 ' + req.url());
        return route.abort();
      }
      if (req.url().endsWith('/api/presence')) return route.fulfill({ json: {} });
      if (!req.url().endsWith('/api/community')) return route.continue();
      const api = demo.forUser(req.headers()['x-demo-did']);
      if (req.method() === 'GET') return route.fulfill({ json: { ...await api.read(), testModels: true } });
      const data = req.postDataJSON();
      writes.push(data);
      return route.fulfill({ json: await api.execute(data) });
    });
    const el = selector => page.locator(selector);
    const field = name => el('.workspace [name=' + name + ']');
    const click = (name, root = page) => root.getByRole('button', { name, exact: true }).click();
    const card = title => el('.grid .card').filter({ hasText: title });
    const report = el('.results'), modal = el('dialog[open]');
    const title = '华东便利店季度零售额';
    await page.goto(origin);
    await openAssessment(page);
    assert.equal(await field('llm').inputValue(), '');
    await field('kind').selectOption('file');
    await field('files').setInputFiles({ name: '私密文件.csv', mimeType: 'text/csv',
      buffer: Buffer.from('门店,月度销售额,手机\n私密门店,100,13812345678\n私密门店,,') });
    await el('.file-info small[title]').waitFor();
    await field('title').fill(title);
    await field('price').fill('0.000011');
    await field('target').selectOption('d1');
    await click('开始评估');
    await report.locator('.metrics').first().waitFor();
    assert.deepEqual(calls, []);
    await field('llm').selectOption('qwen2.5:7b');
    await click('开始评估');
    await report.locator('details summary').click();
    assert.match(await report.innerText(), /资料解读 [\d.]+ 秒 · 需求匹配 [\d.]+ 秒/);
    assert.equal(calls[0].model, 'qwen2.5:7b');
    assert.match(JSON.stringify(calls[0].messages), /月度销售额/);
    assert.equal(await field('description').inputValue(), '');
    await report.locator('[data-local=advice]').click();
    assert.match(await field('description').inputValue(), /模型建议-value/);
    await click('去社区发布');
    await modal.waitFor();
    assert.deepEqual(writes, []);
    await click('确认发布', modal);
    await card(title).waitFor();
    assert.deepEqual(writes.map(x => x.type), ['asset', 'list']);
    assert.match(writes[1].summary, /模型建议-value/);
    assert.doesNotMatch(JSON.stringify(writes), /私密|13812345678|覆盖月份|llm|qwen|did:demo:lab/);

    // 已交付但无转售许可的存量挂单不可被购买。
    await assert.rejects(demo.forUser().execute({ type: 'buy', actor: 'did:demo:alex',
      listingId: resale.id, price: resale.price }), /转售/);
    const buy = card(resale.title).locator('[data-action=buy]');
    if (await buy.isVisible() && await buy.isEnabled()) {
      await buy.click();
      assert.ok(await modal.locator('footer .primary').isDisabled());
      await page.keyboard.press('Escape');
    }
    // 回到本人资产，在同一个浏览器读取刚保存的加密副本。
    await openAssessment(page);
    await field('record').selectOption({ label: title });
    await field('llm').selectOption('qwen2.5:7b');
    await click('开始评估');
    await report.getByText(/本机实测 · 2 条记录，月度销售额有1个空值/).waitFor();
    assert.match(await report.innerText(), /本机字段与统计/);
    await marketTab(page, '数据广场');
    await el('.switch select').selectOption(lab);
    await el('.account[data-id="' + lab + '"]').waitFor();
    await click('发布数据');
    await modal.locator('[data-source-file]').setInputFiles({
      name: 'renamed.csv', mimeType: 'text/csv', buffer: original,
    });
    await modal.locator('[data-rights]').waitFor();
    assert.match(await modal.innerText(), /转售/);
    assert.ok(await modal.locator('footer .primary').isDisabled());
    await page.keyboard.press('Escape');
    await click('评估和匹配', card(title));
    await field('llm').selectOption('gemma3:4b');
    await click('开始评估');
    await report.locator('.match-row').filter({ hasText: seed.demands[0].title }).getByText(/覆盖月份/).waitFor();
    const buyer = calls.at(-1);
    assert.equal(buyer.model, 'gemma3:4b');
    assert.match(JSON.stringify(buyer.messages), /模型建议-value/);
    assert.equal(await report.locator('[data-local=advice]').count(), 0);
    assert.doesNotMatch(JSON.stringify(calls), /13812345678|私密|手机号|sha256:|did:demo/);

    fail = true;
    await field('target').selectOption('d1');
    await click('开始评估');
    await report.locator('.notice').filter({ hasText: /大模型/ }).waitFor();
    assert.match(await report.innerText(), /资料解读耗时 [\d.]+ 秒.*HTTP 503/);
    assert.match(await report.innerText(), /关键词覆盖/);
    assert.ok(await el('.publish [data-action=buy]').isEnabled());
    fail = false;
    pending = Promise.withResolvers();
    await click('开始评估');
    await started.promise;
    await report.locator('[data-progress]').filter({ hasText: /正在进行资料解读.*最长 240 秒/ }).waitFor();
    await field('kind').selectOption('asset');
    pending.resolve();
    pending = null;
    await el('.file-info .notice').waitFor();
    assert.equal(await el('.publish button').count(), 0);
    await field('llm').selectOption('');
    const count = calls.length;
    await click('开始评估');
    await report.locator('.provenance').waitFor();
    assert.doesNotMatch(await report.innerText(), /过时的解读/);
    assert.equal(calls.length, count);

    // 先按金额限制排除候选，再比较公开说明。关闭后移除模型解释。
    const search = async (tab, query, expected) => {
      await marketTab(page, tab);
      await page.getByRole('heading', { name: tab, exact: true }).waitFor();
      if (await el('.hero .model').inputValue() !== 'qwen-local') await el('.hero .model').selectOption('qwen-local');
      await el('[name=q]').fill(query);
      await click('AI 匹配');
      await card(expected).locator('.model-reason').getByText(/覆盖月份/).waitFor();
      assert.equal(calls.at(-1).model, 'qwen2.5-1.5b');
    };
    await search('数据广场', '华东便利店 最高价格 0.000011 测试币', title);
    assert.equal(await card(expensive).count(), 0);
    assert.doesNotMatch(JSON.stringify(calls.at(-1).messages), /2025 华东便利店销售明细/);
    await search('需求广场', '华东便利店 最低预算 0.000013 测试币', seed.demands[0].title);
    assert.equal(await el('.grid .card').count(), 1);
    await el('.hero .model').selectOption('');
    assert.equal(await el('.grid .model-reason').count(), 0);
    assert.equal(calls.length, count + 2, JSON.stringify(calls.slice(count).map(c => c.messages[1].content)));
    assert.equal(writes.length, 2);
    assert.deepEqual(errors, []);
    console.log('模拟 Ollama 和 llama.cpp、卖家采纳、买家匹配、双广场筛选、失败回退、切换数据和转售限制通过');
  } finally {
    await browser.close();
    demo.close();
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
