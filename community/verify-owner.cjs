const assert = require('node:assert/strict');
const { chromium } = require('playwright');

// 两个广场各准备一对带相同标签的本人和他人记录，只读隔离快照。
async function verify() {
  const { createDemo } = await import('./demo/adapter.js');
  const { fixtures } = await import('./demo/fixtures.js');
  const seed = fixtures();
  seed.listings[0].tags.push('报告');
  seed.demands.push({ ...seed.demands[3], id: 'own', title: '品牌经营报告',
    buyer: 'did:demo:alex', budget: '900' });
  const demo = createDemo(seed);
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/api/**', async route => {
      const req = route.request();
      if (!req.url().endsWith('/api/community') || req.method() !== 'GET') {
        errors.push(req.url());
        return route.abort();
      }
      return route.fulfill({ json: await demo.forUser(req.headers()['x-demo-did']).read() });
    });
    const find = s => page.locator(s);
    const owner = id => find('.page:not([inert]) button[data-action=owner][data-id=' + id + ']');
    const cards = find('.grid .card'), query = find('[name=q]'), sort = find('[name=sort]');
    const titles = () => cards.locator('.name').allTextContents();
    const picked = async id => {
      await owner(id).waitFor();
      assert.equal(await find('[data-action=owner][aria-pressed=true]').getAttribute('data-id'), id);
    };
    await page.goto('http://127.0.0.1:' + (process.env.PORT || 4173));
    await find('.hero .model').selectOption('');
    for (const demand of [false, true]) {
      if (demand) await find('nav [data-id=demands]').click();
      const own = demand ? seed.demands.at(-1) : seed.listings[3];
      const other = demand ? seed.demands[3] : seed.listings[0];
      await picked('all');
      assert.equal(await cards.count(), demand ? seed.demands.length : seed.listings.length);
      assert.deepEqual(await cards.locator('.owner-badge').allTextContents(), [demand ? '我的需求' : '我的挂单']);
      await query.fill('预算 0.000015 测试币');
      await query.press('Enter');
      await find('.chips [data-id=报告]').click();
      await sort.selectOption('amountDesc');
      assert.deepEqual(await titles(), [other.title, own.title]);
      await owner('others').click();
      await picked('others');
      assert.deepEqual(await titles(), [other.title]);
      assert.equal(await cards.locator('.owner-badge').count(), 0);
      await owner('mine').click();
      await picked('mine');
      assert.deepEqual(await titles(), [own.title]);
      assert.equal(await cards.locator('[data-action=buy]').count(), 0);
      if (demand) assert.match(await cards.innerText(), /查看响应/);
      await cards.locator('[data-action^=assess-]').click();
      await find('[data-action=assessment-back]').click();
      await picked('mine');
      assert.deepEqual(await titles(), [own.title]);
      await cards.locator(demand ? '[data-action=respond]' : '[data-action=details]').click();
      await find('dialog[open] .close').click();
      await picked('mine');
      assert.deepEqual(await titles(), [own.title]);
      assert.equal(await sort.inputValue(), 'amountDesc');
      assert.equal(await query.inputValue(), '预算 0.000015 测试币');
      assert.equal(await find('.selected-tag').innerText(), '报告');
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 800 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      }
      await page.setViewportSize({ width: 1280, height: 800 });
    }
    await owner('all').click();
    await find('[data-action=asset-match]').click();
    await find('dialog [name=fingerprint]').selectOption('demo:c8420a65');
    await find('[data-action=match-selected]').click();
    assert.ok((await titles()).includes(seed.demands[3].title));
    assert.equal(await cards.locator('.owner-badge').count(), 0);
    await owner('others').click();
    await find('.switch select').selectOption('did:demo:lab');
    await find('.account[data-id="did:demo:lab"]').waitFor();
    await picked('all');
    await owner('mine').click();
    assert.deepEqual((await titles()).sort(), seed.demands.filter(d => d.buyer === 'did:demo:lab').map(d => d.title).sort());
    assert.deepEqual(errors, []);
    console.log('两广场归属、标签与排序、评估与详情返回、资产匹配排除本人、切换身份及移动端通过');
  } finally {
    await browser.close();
    demo.close();
  }
}
verify().catch(e => { console.error(e); process.exitCode = 1; });
