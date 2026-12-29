const { openAssessment, marketTab } = require('./verify-workspace.cjs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

// 接口、凭据、文件均为合成样例。只读本机演示快照，模拟全部外部请求。
async function verify() {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const origin = 'http://127.0.0.1:' + (process.env.PORT || 4173);
    const base = 'https://model.example.org/v1', key = 'test-key-87531', model = 'demo-chat-9';
    const page = await browser.newPage({ viewport: { width: 320, height: 800 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(10000);
    const errors = [], calls = [];
    let fail = false;
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', async route => {
      const req = route.request(), url = req.url();
      if (url === base + '/chat/completions') {
        const headers = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'authorization, content-type',
          'Access-Control-Allow-Methods': 'POST, OPTIONS' };
        if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
        const body = req.postDataJSON();
        calls.push(body);
        if (req.headers().authorization !== 'Bearer ' + key || req.headers().referer || body.model !== model) {
          errors.push('认证、来源或模型名称错误');
        }
        if (fail) return route.fulfill({ status: 503, headers, body: key });
        const keys = body.response_format.json_schema.schema.required;
        const result = Object.fromEntries(keys.map(k => [k, k === 'ok' ? true : /^C\d+$/.test(k)
          ? { fit: '部分符合', reason: '包含销售额字段', gap: '需核对月份' } : '请核对销售额空值']));
        return route.fulfill({ headers, json: { choices: [{ message: { content: JSON.stringify(result) } }] } });
      }
      if (!url.startsWith(origin + '/')) {
        errors.push('意外的外部请求');
        return route.abort();
      }
      if (JSON.stringify([url, req.headers(), req.postData()]).includes(key)) errors.push('密钥进入社区请求');
      if (url.endsWith('/api/community') && req.method() === 'GET') return route.continue();
      if (url.includes('/models/') || url.endsWith('/src/encoder.js')) errors.push('意外加载向量资源');
      if (url.includes('/api/')) {
        errors.push('意外的社区写入');
        return route.abort();
      }
      return route.continue();
    });

    const el = s => page.locator(s), settings = el('[data-action=model-settings]'), form = el('dialog[open] .model-config');
    const field = name => form.locator('[name=' + name + ']');
    const mode = el('.hero .model'), llm = el('.workspace [name=llm]'), report = el('.results');
    const fit = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const noStorage = async () => assert.ok(!await page.evaluate(value =>
      JSON.stringify([localStorage, sessionStorage]).includes(value), key));
    const configure = async test => {
      await settings.click();
      assert.equal(await field('apiKey').inputValue(), '');
      await field('protocol').selectOption('schema');
      await field('endpoint').fill(base);
      await field('modelId').fill(model);
      await field('apiKey').fill(key);
      assert.ok(await form.evaluate(f => f.scrollWidth <= f.clientWidth));
      if (test) {
        await form.locator('[data-test]').click();
        await form.locator('.connection-status').filter({ hasText: /成功/ }).waitFor();
        assert.equal(calls.length, 1);
        assert.doesNotMatch(JSON.stringify(calls[0].messages), /便利店|华东|月度销售额/);
      }
      await form.locator('footer .primary').click();
      await form.waitFor({ state: 'hidden' });
      await noStorage();
    };

    await page.goto(origin);
    assert.equal(await mode.inputValue(), 'auto');
    const values = selector => selector.locator('option').evaluateAll(options => options.map(o => o.value));
    if (process.env.LITE) {
      assert.deepEqual(await values(mode), ['auto', '', 'user-llm']);
      await el('[name=q]').fill('想要餐饮顾客用餐感受 价格不超过 0.000008 测试币');
      await el('.hero form button').click();
      await el('.search-status').filter({ hasText: /关键词与金额筛选/ }).waitFor();
      assert.match(await el('.grid').innerText(), /餐饮门店点评语料/);
      assert.equal(calls.length, 0);
    }
    await openAssessment(page);
    assert.equal(await llm.inputValue(), '');
    if (process.env.LITE) assert.deepEqual(await values(llm), ['', 'user-llm']);
    await marketTab(page, '数据广场');
    await el('[name=q]').fill('华东便利店');
    await configure(true);
    assert.equal(await mode.inputValue(), 'user-llm');
    assert.ok((await el('.model-target').innerText()).includes(model + ' · ' + new URL(base).origin));
    await fit();
    await el('[name=q]').fill('华东便利店');
    await mode.selectOption('');
    await mode.selectOption('user-llm');
    await el('[data-action=owner][data-id=others]').click();
    assert.equal(calls.length, 1);
    await el('.hero form button').click();
    await el('.grid .model-reason').first().waitFor();
    assert.equal(calls.length, 2);
    assert.match(JSON.stringify(calls[1].messages), /华东便利店/);
    assert.doesNotMatch(JSON.stringify(calls[1].messages), /连锁品牌分析报告/);
    await el('[data-action=owner][data-id=mine]').click();
    assert.equal(await el('.grid .model-reason').count(), 0);
    assert.match(await el('.search-status').innerText(), /关键词/);
    assert.equal(calls.length, 2);

    await marketTab(page, '需求广场');
    await mode.selectOption('');
    const chooseAsset = async () => {
      await el('[data-action=asset-match]').click();
      await el('dialog [name=fingerprint]').selectOption('demo:1fd488c0');
      await el('[data-action=match-selected]').click();
    };
    await chooseAsset();
    await mode.selectOption('user-llm');
    assert.equal(calls.length, 2);
    await el('.hero form button').click();
    await el('.grid .model-reason').first().waitFor();
    assert.match(JSON.stringify(calls[2].messages), /会员消费标签包/);
    assert.doesNotMatch(JSON.stringify(calls[2].messages), /复购周期/);
    await chooseAsset();
    await el('.grid .model-reason').first().waitFor();
    assert.match(JSON.stringify(calls[3].messages), /复购周期/);
    await settings.click();
    assert.equal(await field('apiKey').inputValue(), '');
    await form.locator('[data-clear]').click();
    assert.notEqual(await mode.inputValue(), 'user-llm');
    await openAssessment(page);
    await el('.workspace [name=kind]').selectOption('file');
    await el('.workspace [name=files]').setInputFiles({ name: 'private.csv', mimeType: 'text/csv',
      buffer: Buffer.from('门店,月度销售额,手机号\n隐私门店,756410,13812345678\n隐私门店,,') });
    await el('.file-info small[title]').waitFor();
    await el('.workspace [name=title]').fill('门店销售报告');
    assert.equal(await el('.workspace [name=model]').inputValue(), 'auto');
    await el('.workspace [name=target]').selectOption('d1');
    await configure(false);
    assert.equal(await llm.inputValue(), 'user-llm');
    assert.equal(calls.length, 4);
    await el('.run button').click();
    await report.locator('.match-row .model-reason').waitFor();
    assert.match(await report.innerText(), /请核对销售额空值/);
    assert.equal(calls.length, 6);
    assert.match(JSON.stringify(calls[4].messages), /月度销售额/);
    assert.doesNotMatch(JSON.stringify(calls), /隐私门店|756410|13812345678|private\.csv|test-key|sha256:|did:demo/);
    await fit();

    fail = true;
    await el('.run button').click();
    await report.locator('.notice').filter({ hasText: /大模型/ }).waitFor();
    assert.ok(await report.locator('.metrics').first().isVisible());
    assert.ok(await el('.publish [data-local=publish]').isEnabled());
    assert.ok(!(await el('body').innerText()).includes(key));
    await noStorage();
    await el('.switch select').selectOption('did:demo:lab');
    await el('.account[data-id="did:demo:lab"]').waitFor();
    await settings.click();
    assert.equal(await field('endpoint').inputValue(), '');
    assert.equal(await field('apiKey').inputValue(), '');
    assert.equal(await form.locator('[data-clear]').count(), 0);
    assert.equal(calls.length, 7);
    assert.deepEqual(errors, []);
    console.log('自定义接口、主动提交、模型切换、密钥隔离、隐私、故障回退和手机布局通过');
  } finally {
    await browser.close();
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
