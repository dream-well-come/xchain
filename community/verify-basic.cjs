const assert = require('node:assert/strict');
const { chromium } = require('playwright');

// 独立演示实例隔离测试写入，禁止读模型或启动推理。
async function verify() {
  const { createDemo } = await import('./demo/adapter.js');
  const demo = createDemo();
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(7000);
    const blocked = [], errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route(/\/models\/|\/src\/(?:ai|encoder)\.js$/, route => {
      blocked.push(route.request().url());
      return route.abort();
    });
    await page.route('**/api/community', async route => {
      const req = route.request();
      const api = demo.forUser(req.headers()['x-demo-did']);
      if (req.method() === 'GET') {
        const json = await api.read();
        json.vectorModels = ['bge-small-zh-v1.5', 'multilingual-e5-small'];
        for (const asset of json.assets) {
          asset.tags = null;
          delete asset.summary;
        }
        return route.fulfill({ json });
      }
      return route.fulfill({ json: await api.execute(req.postDataJSON()) });
    });
    await page.goto('http://127.0.0.1:' + (process.env.PORT || 4173));
    const modal = page.locator('dialog[open]');
    const field = name => modal.locator(`[name="${name}"]`);
    const click = (name, root = page) => root.getByRole('button', { name, exact: true }).click();
    const submit = async () => {
      await modal.locator('footer .primary').click();
      await modal.waitFor({ state: 'hidden' });
      await page.locator('.page:not([inert])').waitFor();
    };
    const switchTo = async did => {
      await page.locator('.page:not([inert]) .switch select').selectOption('did:demo:' + did);
      await page.locator(`.account[data-id="did:demo:${did}"]`).waitFor();
    };
    const search = async text => {
      await page.locator('.page:not([inert]) [name=q]').fill(text);
      await click('搜索');
      assert.equal(await page.locator('[name=q]').inputValue(), text);
    };
    const first = page.locator('.trade').first();
    const model = page.locator('.hero .model');
    assert.equal(await model.inputValue(), 'auto');
    await model.selectOption('');
    assert.equal(await model.inputValue(), '');
    await page.locator('.seller[data-id="did:demo:zhou"]').first().click();
    assert.match(await modal.innerText(), /4\.79 \/ 5/);
    assert.equal(await modal.locator('.note').count(), 4);
    await page.keyboard.press('Escape');
    await search('华东 预算 0.000015');
    await click('2025 华东便利店销售明细');
    await click('发布声明', modal);
    await field('text').fill('来源说明');
    await submit();
    await click('需求广场');
    await click('匹配我的数据');
    await click('匹配需求', modal);
    assert.equal(await page.locator('.name').first().innerText(), '连锁品牌分析报告');
    await click('发布需求');
    await field('title').fill('门店调研');
    await field('summary').fill('需要实地调研记录');
    await field('budget').fill('0.000008');
    await submit();
    await switchTo('zhou');
    await click('数据广场');
    await click('发布数据');
    await click('选择新文件或评估数据', modal);
    const setup = page.locator('.workspace');
    await setup.locator('[name=kind]').selectOption('asset');
    await setup.locator('[name=record]').selectOption({ label:'电商商品图像样本' });
    await click('去社区发布', setup);
    assert.equal(await field('fingerprint').inputValue(), 'demo:cd1f5c51');
    assert.equal(await field('summary').inputValue(), '');
    await field('summary').fill('手写的门店调研摘要');
    await field('price').fill('0.0000075');
    await submit();
    await click('需求广场');
    await page.getByRole('heading', { name: '需求广场', exact: true }).waitFor();
    await search('调研 预算 0.000008 以上');
    assert.equal(await page.locator('.card').count(), 1);
    await click('响应需求');
    await click('提交响应', modal);
    await modal.waitFor({ state: 'hidden' });
    await switchTo('alex');
    await click('查看响应 (1)');
    await click('查看并交易', modal);
    await submit();
    assert.match(await first.innerText(), /待交付/);
    await switchTo('zhou');
    await click('执行交付', first);
    await submit();
    assert.match(await first.innerText(), /已交付/);
    await click('评价对方', first);
    await field('score').selectOption('4');
    await field('text').fill('沟通及时');
    await submit();
    await switchTo('alex');
    await click('回复评价', first);
    await field('text').fill('谢谢');
    await submit();
    assert.match(await first.innerText(), /公开回复.*谢谢/);
    await click('数据广场');
    await click('发布数据');
    await modal.locator('[data-source-file]').setInputFiles({
      name:'summary.txt', mimeType:'text/plain', buffer:Buffer.from('门店调研记录'),
    });
    await modal.locator('.assistant summary').click();
    await modal.locator('.source').fill('第一句。第二句。第三句。第四句。');
    await click('生成摘要', modal);
    await modal.locator('.draft p').waitFor();
    assert.equal(await modal.locator('.draft p').innerText(), '第一句。 第二句。 第三句。');
    assert.deepEqual(blocked, []);
    console.log('无 AI 浏览、关键词与资产匹配、手工挂单、需求、报价、确认、交付、评价、回复、声明及基础摘要通过');
    await modal.locator('.model').selectOption('bge-small-zh-v1.5');
    await click('生成摘要', modal);
    await modal.getByText(/已改用基础摘录/).waitFor();
    await page.keyboard.press('Escape');
    await search('华东便利店');
    await model.selectOption('multilingual-e5-small');
    await page.getByText(/已切换到关键词/).waitFor();
    assert.equal(await model.inputValue(), '');
    assert.equal(await page.locator('.name').first().innerText(), '2025 华东便利店销售明细');
    assert.ok(blocked.length > 0);
    assert.deepEqual(errors, []);
    console.log('模型组件缺失后自动恢复基础匹配和摘要通过');

    // 模型加载卡住期间也能打开交易、切换页面、改用基础搜索。
    await page.unroute(/\/models\/|\/src\/(?:ai|encoder)\.js$/);
    await page.reload();
    await page.evaluate(() => {
      window.Worker = class {
        postMessage() { window.started = true; }
        terminate() {}
      };
    });
    await model.selectOption('bge-small-zh-v1.5');
    await click('华东便利店');
    await page.waitForFunction(() => window.started);
    await click('发起交易', page.locator('.card').first());
    await modal.getByText('确认交易', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await click('需求广场');
    await click('匹配我的数据');
    await page.keyboard.press('Escape');
    assert.equal(await model.inputValue(), 'bge-small-zh-v1.5');
    await model.selectOption('');
    await search('连锁品牌');
    assert.equal(await page.locator('.name').first().innerText(), '连锁品牌分析报告');
    assert.deepEqual(errors, []);
    console.log('推理未返回时交易入口、切页和普通匹配通过');
  } finally {
    await browser.close();
    demo.close();
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
