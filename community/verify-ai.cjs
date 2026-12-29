const { openAssessment, marketTab } = require('./verify-workspace.cjs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

// 可选浏览器验收。使用已运行的本机演示和真实模型，不发布挂单。
async function verify() {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(95000);
    const origin = 'http://127.0.0.1:' + (process.env.PORT || 4173);
    const unexpected = [];
    page.context().on('request', req => {
      if (new URL(req.url()).origin !== origin || req.method() !== 'GET') unexpected.push(req.url());
    });
    await page.goto(origin);
    const click = name => page.getByRole('button', { name, exact: true }).click();
    const ready = () => page.locator('.page:not([inert]) .search-status:empty').waitFor({ state: 'attached' });
    const search = async text => {
      const field = page.locator('[name=q]');
      await field.fill(text);
      await field.press('Enter');
      await ready();
    };
    for (const model of ['bge-small-zh-v1.5', 'multilingual-e5-small']) {
      await page.locator('.hero .model').selectOption(model);
      await ready();
      await click('更多标签');
      const panel = page.locator('.tag-picker');
      await panel.locator('input').fill('零售');
      await click('语义搜索');
      await panel.locator('.related [data-pick=零售]').waitFor();
      await panel.locator('.related [data-pick=零售]').click();
      await click('语义关联');
      await panel.locator('.related').getByText(/语义关联|暂无语义关联标签/).waitFor();
      await page.keyboard.press('Escape');
      await search('饭店顾客评论');
      assert.equal(await page.locator('.name').first().innerText(), '餐饮门店点评语料');
      await search('饭店顾客评论 预算 0.000005 测试币');
      assert.equal(await page.locator('.card').count(), 0);
      await marketTab(page, '需求广场');
      await page.getByRole('heading', { name: '需求广场' }).waitFor();
      await click('发布需求');
      const form = page.locator('dialog[open]');
      await form.locator('[name=title]').fill('华东零售');
      await click('推荐标签');
      await form.locator('[data-action=add-tag][data-id=华东]').waitFor();
      await form.getByText(/正在本机补充语义建议/).waitFor({ state: 'hidden' });
      assert.doesNotMatch(await form.innerText(), /模型不可用/);
      await form.locator('[name=tags]').fill('零售商店');
      await click('查找近义标签');
      await form.locator('.suggestions').getByText(/点击替换|暂无新建议/).waitFor();
      assert.equal(await form.locator('[name=tags]').inputValue(), '零售商店');
      await page.keyboard.press('Escape');
      await search('餐厅用户口碑');
      assert.equal(await page.locator('.name').first().innerText(), '餐饮点评情感分析');
      await click('匹配我的数据');
      await click('匹配需求');
      await ready();
      assert.equal(await page.locator('.name').first().innerText(), '连锁品牌分析报告');
      await marketTab(page, '数据广场');
      await click('发布数据');
      await form.locator('[data-source-file]').setInputFiles({
        name: 'report.txt', mimeType: 'text/plain', buffer: Buffer.from('季度销售报告'),
      });
      await form.locator('.assistant summary').click();
      assert.equal(await page.locator('dialog .model').inputValue(), model);
      const field = page.locator('[name=summary]');
      const initial = await field.inputValue();
      await page.locator('.source').fill('统计连锁门店季度收入。电话 13812345678。对比地区销售额。附门店数量与品类分布。');
      await click('生成摘要');
      await page.locator('.draft p').waitFor();
      const draft = await page.locator('.draft p').innerText();
      assert.ok(draft && draft.length <= 180 && !draft.includes('13812345678'));
      assert.equal(await field.inputValue(), initial);
      await click('填入公开摘要');
      assert.equal(await field.inputValue(), draft);
      await page.keyboard.press('Escape');
      await openAssessment(page);
      await page.locator('[name=kind]').selectOption('file');
      await page.locator('[type=file]').setInputFiles({ name: 'test.csv', mimeType: 'text/csv',
        buffer: Buffer.from('门店,品类,月度销售额,手机号\n本机样本,食品,200,13812345678') });
      await page.locator('.file-info').getByText(/sha256/).waitFor();
      await page.locator('[name=title]').fill('2025 华东便利店销售明细');
      await page.locator('[value=tags]').check();
      await page.locator('[value=summary]').check();
      assert.equal(await page.locator('[name=model]').inputValue(), model);
      await click('开始评估');
      const report = page.locator('.results');
      await report.getByText(/说明与文件内容的语义相似度/).waitFor();
      const text = await report.innerText();
      assert.match(text, /华东便利店全年销售数据/);
      assert.match(text, /0\.0000124 测试币/);
      assert.match(text, /包含字段 门店、品类、月度销售额/);
      assert.doesNotMatch(text, /本机样本|13812345678|AI 不可用/);
      assert.equal(await page.locator('[name=description]').inputValue(), '');
      await marketTab(page, '数据广场');
      await ready();
      console.log(model, '通过');
    }
    assert.deepEqual(unexpected, []);
  } finally {
    await browser.close();
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
