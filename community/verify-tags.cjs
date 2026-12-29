const assert = require('node:assert/strict');
const { chromium } = require('playwright');

// 新增记录仅在隔离演示实例里使用。大样本只注入浏览器快照。
async function verify() {
  const { createDemo } = await import('./demo/adapter.js');
  const demo = createDemo();
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(20000);
    const origin = 'http://127.0.0.1:' + (process.env.PORT || 4173);
    let large = false;
    const errors = [], writes = [], models = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route(/\/models\/|\/src\/(?:ai|encoder)\.js$/, r => {
      models.push(r.request().url());
      return r.abort();
    });
    await page.route('**/api/presence', route => route.fulfill({ json:{} }));
    await page.route('**/api/community', async route => {
      const request = route.request();
      const api = demo.forUser(request.headers()['x-demo-did']);
      if (request.method() === 'POST') {
        const post = request.postDataJSON();
        writes.push(post);
        return route.fulfill({ json: await api.execute(post) });
      }
      const state = await api.read();
      state.vectorModels = ['bge-small-zh-v1.5'];
      if (large) {
        for (const group of ['listings', 'demands']) {
          const sample = state[group][0];
          state[group] = Array.from({ length: 5000 }, (_, i) => ({ ...sample, id: group + i,
            tags: [i === 4999 ? '重庆银行' : '很长的行业分类名称' + i, i % 2 ? '零售' : '金融'] }));
        }
      }
      return route.fulfill({ json: state });
    });
    const find = selector => page.locator(selector);
    const modal = find('dialog[open]');
    const click = (name, where = page) => where.getByRole('button', { name, exact: true }).click();
    const field = name => modal.locator('[name=' + name + ']');
    const ready = () => find('.page:not([inert]) .chips').waitFor();
    const open = async () => {
      await click('更多标签');
      await modal.locator('.tag-total').waitFor();
    };
    const submit = async () => {
      await modal.locator('footer .primary').click();
      await modal.waitFor({ state: 'hidden' });
      await ready();
    };
    await page.goto(origin);
    await click('零售', find('.chips'));
    assert.equal(await find('.card').count(), 2);
    await click('华东', find('.chips'));
    assert.equal(await find('.card').count(), 1);
    await click('清空标签');
    await open();
    assert.match(await modal.locator('.highlights').innerText(), /最近使用/);
    await modal.locator('input').fill('canyin');
    await modal.locator('[data-pick=餐饮]:visible').click();
    await click('取消', modal);
    assert.equal(await find('.card').count(), 6);
    await click('发布数据');
    await modal.locator('[data-source-file]').setInputFiles({
      name:'report.csv', mimeType:'text/csv', buffer:Buffer.from('region,amount\n1,10'),
    });
    await modal.locator('[data-source-hash]').waitFor();
    await field('title').fill('跨境销售记录');
    await field('summary').fill('测试用例');
    await field('tags').fill('华东,跨境');
    await field('price').fill('0.00045');
    await submit();
    assert.deepEqual(writes.at(-1).listingTags, ['华东', '跨境']);
    await click('需求广场');
    await click('发布需求');
    await field('title').fill('华东跨境零售');
    await field('summary').fill('月度销售额');
    await field('tags').fill('ＡＩ，ai');
    await click('推荐标签', modal);
    await click('跨境', modal);
    await field('budget').fill('0.0005');
    await submit();
    assert.deepEqual(writes.at(-1).tags, ['AI', '跨境']);
    await open();
    await modal.locator('input').fill('kj');
    await modal.locator('[data-pick=跨境]:visible').click();
    await submit();
    assert.equal(await find('.card').count(), 1);
    await find('.switch select').selectOption('did:demo:lab');
    await ready();
    await open();
    assert.doesNotMatch(await modal.innerText(), /最近使用/);
    await page.keyboard.press('Escape');
    console.log('共现、组合筛选、取消、按身份隔离最近使用、两端发布及跨广场推荐通过');

    assert.deepEqual(models, []);
    await find('.hero .model').selectOption('bge-small-zh-v1.5');
    await open();
    await modal.locator('input').fill('华东');
    await click('语义搜索', modal);
    await modal.getByText(/模型不可用/).waitFor();
    await modal.locator('[data-pick=华东]:visible').click();
    await submit();
    assert.equal(await find('.grid .card').count(), 1);
    await click('发布需求');
    await field('title').fill('华东地区');
    await click('推荐标签', modal);
    await modal.getByText(/已保留关键词建议/).waitFor();
    await click('华东', modal);
    assert.equal(await field('tags').inputValue(), '华东');
    await page.keyboard.press('Escape');
    assert(models.length > 0);
    models.length = 0;
    console.log('本机推理组件不可用时仍可检索、筛选及选用标签建议');

    large = true;
    await page.reload();
    for (const tab of ['数据广场', '需求广场']) {
      await click(tab);
      await ready();
      await page.getByRole('heading', { name: tab, exact: true }).waitFor();
      assert.equal(await find('.grid .card').count(), 24);
      await click('下一页');
      assert.match(await find('.pager').innerText(), /第 2 /);
      for (const width of [1280, 820, 390, 320]) {
        await page.setViewportSize({ width, height: 760 });
        const visible = await find('.quick-tags button:visible').count();
        assert(visible > 0 && visible <= (width <= 800 ? 5 : 8));
        assert(await find('.chips').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      }
      await open();
      assert.match(await modal.locator('.tag-total').innerText(), /5002/);
      assert.equal(await modal.locator('.tag-list [data-pick]').count(), 36);
      await click('下一页', modal);
      assert.match(await modal.locator('.pager').innerText(), /2 \/ 139/);
      await click('C', modal);
      assert.equal(await modal.locator('.tag-list [data-pick]').count(), 1);
      await modal.locator('input').fill('cqyh');
      assert(await modal.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      await modal.locator('[data-pick=重庆银行]:visible').click();
      await modal.locator('.tag-list [data-pick=零售]').click();
      await submit();
      assert.equal(await find('.grid .card').count(), 1);
      assert.equal(await find('.selected-tag').count(), 2);
      await click('全部', find('.chips'));
      await page.setViewportSize({ width: 1280, height: 800 });
      console.log(tab, '5002 标签、卡片及标签分页、首字母、简拼、交集和四种宽度通过');
    }
    assert.deepEqual(models, []);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    demo.close();
  }
}
verify().catch(e => { console.error(e); process.exitCode = 1; });
