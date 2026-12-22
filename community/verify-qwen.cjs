const assert = require('node:assert/strict');
const { chromium } = require('playwright');

// 使用真实本机 llama.cpp。只读演示快照，原件、推理结果均不提交社区。
async function verify() {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(135000);
    const origin = 'http://127.0.0.1:' + (process.env.PORT || 4173);
    const endpoint = 'http://127.0.0.1:18081/v1/chat/completions';
    const calls = [], errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('response', r => {
      if (r.url() === endpoint) console.log('本机 Qwen 响应', calls.length, r.status());
    });
    page.on('requestfailed', r => console.error('请求失败', r.url(), r.failure()));
    page.on('request', r => {
      if (r.url() === endpoint && r.method() === 'POST') calls.push(r.postDataJSON());
      else if (r.method() !== 'GET' || !r.url().startsWith(origin + '/')) errors.push(r.url());
    });
    const click = name => page.getByRole('button', { name, exact: true }).click();
    const field = name => page.locator('.workspace [name=' + name + ']');
    const result = page.locator('.results');
    const run = async () => {
      await field('llm').selectOption('user-llm');
      await click('发送并评估');
      await result.locator('.model-reason, .notice').first().waitFor();
      // 质量解读与需求对照为两次独立请求，每次的应用超时为 120 秒。
      await result.getByText(/大模型解读|大模型不可用/).first().waitFor({ timeout: 250000 });
      const text = await result.innerText();
      console.log(text.slice(0, 460));
      assert.match(text, /大模型解读/);
      assert.match(text, /内容匹配/);
      assert.doesNotMatch(text, /(?:用途与限制|质量与核验|需核对)\s+缺失\s*\n/);
      assert.doesNotMatch(text, /私密门店|13812345678|PRIVATE/);
    };
    await page.goto(origin);
    await click('数据评估');
    await click('大模型设置');
    const config = page.locator('.model-config');
    await config.locator('[name=protocol]').selectOption('schema');
    await config.locator('[name=endpoint]').fill('http://127.0.0.1:18081/v1');
    await config.locator('[name=modelId]').fill('qwen2.5-1.5b');
    await click('测试连接');
    await config.locator('.connection-status').filter({ hasText: /成功|失败|超时|未按|无法/ }).waitFor();
    assert.match(await config.innerText(), /连接成功/);
    assert.equal(calls.length, 1);
    calls.length = 0;
    await click('保存并选用');
    await field('kind').selectOption('file');
    await field('files').setInputFiles({ name: 'PRIVATE.csv', mimeType: 'text/csv',
      buffer: Buffer.from('门店,月份,品类,销售额,手机\n私密门店,2025-02,饮料,125,13812345678\n私密门店,2025-03,饮料,,') });
    await page.locator('.file-info small[title]').waitFor();
    await field('title').fill('华东便利店月度销售表');
    await field('target').selectOption('d1');
    await field('price').fill('2000');
    await page.locator('input[value=summary]').check();
    await run();
    assert.match(await result.innerText(), /超出预算/);
    assert.match(await result.innerText(), /本机实测 · 2 条记录，销售额有1个空值/);
    assert.match(await result.innerText(), /月份列覆盖2025年2个月/);
    assert.match(await result.locator('.match-row .model-reason').innerText(), /2个月|两个月/);
    assert.doesNotMatch(await result.innerText(), /没有2025年的数据|已满足华东便利店全年/);
    assert.doesNotMatch(JSON.stringify(calls), /2025-02|2025-03/);
    assert.doesNotMatch(calls[0].messages[1].content, /华东便利店全年销售数据/);
    assert.match(calls[1].messages[1].content, /华东便利店全年销售数据/);
    assert.ok(!await result.locator('[data-local=publish]').count());
    assert.equal(await field('description').inputValue(), '');
    await click('数据广场');
    await page.locator('.card').filter({ hasText: '2025 华东便利店销售明细' }).getByRole('button', { name: '评估和匹配' }).click();
    await field('target').selectOption('manual');
    await field('query').fill('需要门店每天的客流量和逐笔成交时间');
    await run();
    assert.match(await result.innerText(), /仅卖家公开描述/);
    assert.doesNotMatch(await result.innerText(), /内容匹配 · 符合/);
    assert.equal(await result.locator('[data-local=advice]').count(), 0);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 820 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    await page.setViewportSize({ width: 1280, height: 850 });
    await click('需求广场');
    await page.locator('.hero .model').selectOption('qwen-local');
    await page.locator('[name=q]').fill('华东门店品类销售 最低预算 1300 聪');
    await click('AI 匹配');
    const market = page.locator('.grid .model-reason');
    await market.or(page.locator('.search-status').filter({ hasText: /不可用/ })).first().waitFor();
    assert.ok(await market.count(), await page.locator('.search-status').innerText());
    console.log(await market.innerText());
    assert.equal(await page.locator('.grid .card').count(), 1);
    assert.match(await market.innerText(), /门店|销售|品类/);
    assert.equal(calls.length, 5);
    assert.doesNotMatch(JSON.stringify(calls), /私密门店|13812345678|PRIVATE|did:demo|sha256:|手机号/);
    assert.deepEqual(errors, []);
    console.log('自定义地址连接真实 Qwen、卖家分析、买家需求对照、本机测试预设、移动端与隐私检查通过');
  } finally { await browser.close(); }
}
verify().catch(e => { console.error(e); process.exitCode = 1; });
