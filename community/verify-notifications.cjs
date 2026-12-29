const { openAssessment, marketTab } = require('./verify-workspace.cjs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

// 每次测试使用独立的内存社区，浏览器仅能读取该社区的快照。
async function verify() {
  const { createDemo } = await import('./demo/adapter.js');
  const { fixtures } = await import('./demo/fixtures.js');
  const seed = fixtures();
  const [alex, lin, , lab, city] = seed.identities.map(i => i.did);
  seed.demands[0].buyer = seed.demands[3].buyer = alex;
  const demo = createDemo(seed);
  const submit = (actor, input) => demo.forUser(actor).execute({ actor, ...input });
  const offer = (demandId, { id, seller, price }) => submit(seller, { type: 'offer', demandId, listingId: id, price });
  const buy = (actor, { id, price }) => submit(actor, { type: 'buy', listingId: id, price });
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    let unavailable = false;
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/api/**', async route => {
      const req = route.request();
      if (!req.url().endsWith('/api/community') || req.method() !== 'GET') {
        errors.push(req.url());
        return route.abort();
      }
      if (unavailable) return route.fulfill({ status: 503, json: { error: '测试服务暂停' } });
      return route.fulfill({ json: await demo.forUser(req.headers()['x-demo-did']).read() });
    });
    const find = selector => page.locator(selector);
    const button = name => page.getByRole('button', { name, exact: true });
    const card = title => find('.grid .card').filter({ hasText: title });
    const counts = async (locator, n) => {
      const badge = locator.locator('.notice-count');
      if (n) await badge.filter({ hasText: new RegExp('^' + n + '$') }).waitFor();
      assert.deepEqual(await badge.allTextContents(), n ? [String(n)] : []);
    };
    const tab = async (name, id) => {
      await button(name).click();
      await find('.page:not([inert]) nav .active[data-id=' + id + ']').waitFor();
    };
    const identity = async did => {
      await find('.switch select').selectOption(did);
      await find('.page:not([inert]) .account[data-id="' + did + '"]').waitFor();
    };
    const checkUpdates = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.goto('http://127.0.0.1:' + (process.env.PORT || 4178));
    const query = find('[name=q]');
    await query.fill('未提交的检索词');
    await counts(find('.page nav'), 0);
    const [first, second, third, mine] = seed.listings;
    await offer('d1', first);
    await offer('d1', third);
    await offer('d4', second);
    await buy(lin, mine);
    await buy(city, mine);
    await checkUpdates();
    await counts(button('我的交易'), 2);
    await counts(button('数据广场'), 2);
    await counts(button('我的挂单'), 2);
    await counts(card(mine.title), 2);
    assert.equal(await query.inputValue(), '未提交的检索词');
    await counts(button('需求广场'), 3);
    await tab('需求广场', 'demands');
    await counts(button('我的需求'), 3);
    await button('我的需求').click();
    await counts(card(seed.demands[0].title), 2);
    await page.setViewportSize({ width: 320, height: 800 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await button('查看响应 (2)').click();
    assert.equal(await find('dialog [data-action=buy]').count(), 2);
    await find('dialog .close').click();
    await counts(button('我的需求'), 1);
    await counts(card(seed.demands[0].title), 0);
    await counts(card(seed.demands[3].title), 1);
    await page.reload();
    await counts(button('需求广场'), 1);
    await identity(lab);
    await counts(find('.page nav'), 0);
    await identity(alex);
    await counts(button('我的交易'), 2);
    await buy(alex, first);
    await tab('我的交易', 'trades');
    await counts(button('我的交易'), 0);
    await counts(button('数据广场'), 0);
    await tab('数据广场', 'plaza');
    await counts(button('我的挂单'), 0);
    await submit(lin, { type: 'deliver', tradeId: seed.trades[0].id });
    await checkUpdates();
    await counts(button('我的交易'), 1);
    await counts(button('我的挂单'), 0);
    await counts(button('需求广场'), 1);
    await tab('我的交易', 'trades');
    await buy(lin, mine);
    // 页面一直停在交易列表，等待下一次定时检查。
    await find('nav [data-id=trades] .notice-count').waitFor({ timeout: 15000 });
    await counts(button('我的交易'), 1);
    await find('.trade [data-action=trade]:has(.notice-count)').click();
    await find('dialog .close').click();
    await counts(button('我的交易'), 0);
    await counts(button('需求广场'), 1);
    const order = seed.trades[0];
    const orderButton = find('[data-action=trade][data-id="' + order.id + '"]');
    const orderCard = find('.trade').filter({ has: orderButton });
    assert.equal(await orderCard.locator('[data-action=review]').count(), 0);
    await orderButton.click();
    await find('dialog').getByText(/待交付/).waitFor();
    await submit(alex, { type: 'deliver', tradeId: order.id });
    await checkUpdates();
    await find('dialog').getByText('已交付', { exact: true }).waitFor();
    await find('dialog .close').click();
    await counts(button('我的交易'), 0);
    await orderCard.locator('[data-action=review]').waitFor();
    await tab('需求广场', 'demands');
    await button('查看响应 (1)').click();
    await offer('d4', third);
    await checkUpdates();
    await find('dialog [data-action=buy]').nth(1).waitFor();
    await find('dialog .close').click();
    await counts(button('我的需求'), 0);
    await button('发布需求').click();
    await find('dialog [name=title]').fill('尚未提交');
    await checkUpdates();
    assert.equal(await find('dialog [name=title]').inputValue(), '尚未提交');
    await find('dialog .close').click();
    await tab('数据广场', 'plaza');
    await button('发布数据').click();
    await find('dialog [data-source-file]').setInputFiles({
      name:'report.txt', mimeType:'text/plain', buffer:Buffer.from('private data'),
    });
    await find('dialog [data-source-hash]').waitFor();
    await find('dialog [name=price]').fill('0.0000045');
    // 发布弹窗在编辑期间暂停轮询，关闭后应能恢复。
    await checkUpdates();
    assert.equal(await find('dialog [name=price]').inputValue(), '0.0000045');
    assert.ok(await find('dialog footer .primary').isEnabled());
    await find('dialog .close').click();
    const synced = page.waitForResponse(r => r.url().endsWith('/api/community'));
    await checkUpdates();
    await synced;
    await openAssessment(page);
    const price = find('.workspace [name=price]');
    await price.fill('0.0000045');
    const refresh = page.waitForResponse(r => r.url().endsWith('/api/community'));
    await checkUpdates();
    await refresh;
    assert.equal(await price.inputValue(), '0.0000045');
    await button('大模型设置').click();
    await find('dialog [name=endpoint]').fill('https://model.example.org/v1');
    await find('dialog [name=modelId]').fill('test-model');
    await button('保存并选用').click();
    await find('.llm-service').filter({ hasText: 'test-model · https://model.example.org' }).waitFor();
    unavailable = true;
    await page.reload();
    await button('重新加载').waitFor();
    unavailable = false;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await marketTab(page, '数据广场');
    await button('我的挂单').waitFor();
    // 模拟挂单等待入块时刷新。确认后只应恢复响应草稿，不能自动发出报价。
    const confirmed = { ...mine, id: 'new-listing', price: '450' };
    await page.evaluate(([actor, id]) => sessionStorage.setItem('ds:targets:' + actor, JSON.stringify([[id, 'd3']])),
      [alex, confirmed.id]);
    await page.reload();
    await button('我的挂单').waitFor();
    assert.equal(await find('dialog[open]').count(), 0);
    seed.listings.unshift(confirmed);
    await checkUpdates();
    await button('提交响应').waitFor();
    assert.equal(await find('dialog [name=listingId]').inputValue(), confirmed.id);
    await find('dialog .close').click();
    await tab('数据广场', 'plaza');
    const sale = seed.trades[0];
    for (let i = 0; i < 100; i++) seed.trades.push({ ...sale, id: 'bulk-' + i });
    await checkUpdates();
    await find('nav [data-id=trades] .notice-count').filter({ hasText: '99+' }).waitFor();
    assert.equal(await button('我的挂单').getAttribute('aria-description'), '100 笔交易有更新');
    await button('我的挂单').click();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
      [...document.querySelectorAll('.notice-count')].every(mark => {
        const { left, right } = mark.getBoundingClientRect();
        return left >= 0 && right <= innerWidth && getComputedStyle(mark).position === 'absolute';
      })));
    assert.deepEqual(errors, []);
    console.log('交易及响应角标、按条已读、身份隔离、草稿保留、详情同步、评价门槛、重连恢复、定时更新和窄屏 99+ 显示通过');
  } finally {
    await browser.close();
    demo.close();
  }
}
verify().catch(e => { console.error(e); process.exitCode = 1; });
