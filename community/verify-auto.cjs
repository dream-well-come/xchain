const assert = require('node:assert/strict');
const { chromium } = require('playwright');

async function verify() {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage(), origin = 'http://127.0.0.1:' + (process.env.PORT || 4173);
    const weights = [], unexpected = [];
    page.setDefaultTimeout(95000);
    page.on('request', req => {
      if (!req.url().startsWith(origin + '/') || req.method() !== 'GET') unexpected.push(req.url());
      if (req.url().endsWith('.onnx')) weights.push(req.url());
    });
    const status = page.locator('.search-status'), result = page.locator('.grid .name');
    const run = async (query, route) => {
      await page.locator('[name=q]').fill(query);
      await page.locator('[name=q]').press('Enter');
      await status.filter({ hasText: /自动匹配 ·/ }).waitFor();
      assert.match(await status.innerText(), route);
      console.log(query, await status.innerText(), await result.allTextContents());
    };
    await page.goto(origin);
    await run('预算 0.000005 测试币', /金额筛选/);
    await run('华东便利店', /关键词/);
    assert.deepEqual(weights, []);
    await run('饭店顾客评论', /BGE/);
    assert.equal(await result.first().innerText(), '餐饮门店点评语料');
    await run('饭店顾客评论 预算 0.000005 测试币', /BGE/);
    assert.equal(await result.count(), 0);
    await run('restaurant reviews', /E5/);
    assert.equal(await result.first().innerText(), '餐饮门店点评语料');
    assert.equal(weights.length, 2);
    await page.locator('.hero .model').selectOption('');
    assert.equal(await result.count(), 0);
    assert.deepEqual(unexpected, []);
  } finally { await browser.close(); }
}
verify().catch(e => { console.error(e); process.exitCode = 1; });
