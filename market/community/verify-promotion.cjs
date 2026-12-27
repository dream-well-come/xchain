const assert = require('node:assert/strict');
const { once } = require('node:events');
const { chromium } = require('playwright');

// 使用独立演示实例，付款走本机 HTTP 和模拟收款服务。
async function verify() {
  process.env.PORT = process.env.PROMOTION_TEST_PORT || '4193';
  const { serveDemo } = await import('./demo/server.js');
  const { createDemo } = await import('./demo/adapter.js');
  const demo = createDemo(), server = serveDemo(demo);
  let browser;
  try {
    await once(server, 'listening');
    const before = await demo.forUser().read();
    const own = before.listings.find(l => l.seller === before.did);
    browser = await chromium.launch({ channel: 'chrome' });
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    const errors = [], payments = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => {
      if (r.method() === 'POST' && r.url().endsWith('/api/community')) payments.push(r.postDataJSON());
    });
    const cards = page.locator('.grid .card');
    const titles = () => cards.locator('.name').allTextContents();
    const modal = page.locator('dialog[open]');
    const button = name => page.getByRole('button', { name, exact: true });
    const sort = page.locator('.bar select[name=sort]');
    const fit = async () => {
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 820 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      }
    };
    async function checkSort(rows, amount) {
      const choices = { newest: 'publishedAt', oldest: 'publishedAt', amountAsc: amount, amountDesc: amount };
      if (amount === 'budget') choices.ending = 'expiresAt';
      for (const [key, field] of Object.entries(choices)) {
        await sort.selectOption(key);
        const sign = ['newest', 'amountDesc'].includes(key) ? -1 : 1;
        const expected = rows.toSorted((a, b) => sign * (a[field] - b[field]));
        assert.deepEqual(await titles(), expected.map(r => r.title), key);
      }
      await sort.selectOption('default');
    }

    await page.clock.install();
    await page.goto('http://127.0.0.1:' + process.env.PORT);
    await sort.waitFor();
    assert.equal(await cards.filter({ has: page.locator('time') }).count(), before.listings.length);
    assert.notEqual((await titles())[0], own.title);
    await button('付费推广').click();
    const text = await modal.innerText();
    for (const value of [own.title, '0.000001 测试币', '24 小时', '模拟']) assert.ok(text.includes(value), text);
    await button('取消').click();
    assert.equal(payments.length, 0);
    await button('付费推广').click();
    const receipt = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/community'));
    await modal.locator('footer .primary').click();
    assert.equal((await (await receipt).json()).status, 'promoted');
    assert.deepEqual(payments.map(p => [p.type, p.listingId]), [['promote', own.id]]);
    await cards.first().locator('.tags .promoted').waitFor();
    assert.equal((await titles())[0], own.title);
    assert.deepEqual((await demo.forUser().read()).trades, before.trades);

    await page.locator('.switch select').selectOption('did:demo:lab');
    await page.locator('.account[data-id="did:demo:lab"]').waitFor();
    await checkSort(before.listings, 'price');
    assert.equal((await titles())[0], own.title);
    assert.match(await cards.first().locator('.tags .promoted').innerText(), /推广/);
    assert.equal(await button('付费推广').count(), 0);
    await fit();
    await page.locator('[name=q]').fill('最高价格 0.000005 测试币');
    await button('搜索').click();
    assert.deepEqual((await titles()).sort(), before.listings.filter(l => +l.price <= 500).map(l => l.title).sort());
    assert.equal(await cards.locator('.promoted').count(), 0);

    await button('需求广场').click();
    await page.getByRole('heading', { name: '需求广场', exact: true }).waitFor();
    await checkSort(before.demands, 'budget');
    await fit();
    await button('数据广场').click();
    await cards.first().locator('.promoted').waitFor();
    const search = page.locator('[name=q]');
    await search.fill('未提交搜索词');
    await page.clock.fastForward(86401000);
    await cards.locator('.promoted').waitFor({ state: 'detached' });
    assert.equal(await search.inputValue(), '未提交搜索词');
    assert.equal((await titles())[0], before.listings[0].title);
    assert.deepEqual(errors, []);
    console.log('取消、付款确认、跨身份推广、预算过滤、两广场手动排序、自动到期和移动端通过');
  } finally {
    await browser?.close();
    server.close();
    demo.close();
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
