const { openAssessment } = require('./verify-workspace.cjs');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { chromium } = require('playwright');

// 每条 64 字节，前 17 MiB 无缺失。链接前缀截在记录中间，只有完整读取才能看到末尾的空值。
const prefix = 16 * 1024 ** 2, count = 17 * 16384;
const header = '门店,销售额\n', row = 'PRIVATE-CELL-'.padEnd(56, 'X') + ',738491\n';
const csv = empty => Buffer.from(header + row.repeat(count) + 'PRIVATE-END,\n'.repeat(empty));
const local = csv(7), remote = csv(13);
const address = 'https://data.example.org/private-source.csv?token=PRIVATE-URL';
const model = 'https://model.example.org/v1';
const privateData = /PRIVATE-|738491|private-source|private-local|data\.example\.org/;

async function verify() {
  const { createDemo } = await import('./demo/adapter.js');
  const origin = 'http://127.0.0.1:' + (process.env.PORT || 4173);
  const browser = await chromium.launch({ channel: 'chrome' });
  const demo = createDemo();
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(30000);
    const errors = [], reads = [], calls = [], posts = [];
    const headers = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'range, content-type', 'Access-Control-Expose-Headers': 'Content-Range' };
    page.on('pageerror', e => errors.push(e.message));
    // 外部文件和模型均为固定响应。挂单写入独立内存实例，不影响预览服务中的记录。
    await page.route('**/*', async route => {
      const req = route.request(), url = req.url();
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (url === address) {
        const range = req.headers().range;
        reads.push(range);
        if (req.method() !== 'GET' || req.headers().referer || req.headers().authorization) errors.push('来源请求不正确');
        if (range) {
          const end = Number(range.split('-')[1]);
          return route.fulfill({ status: 206, contentType: 'text/csv', body: remote.subarray(0, end + 1),
            headers: { ...headers, 'Content-Range': 'bytes 0-' + end + '/' + remote.length } });
        }
        return route.fulfill({ headers, contentType: 'text/csv', body: remote });
      }
      if (url === model + '/chat/completions') {
        const body = req.postDataJSON();
        calls.push(body);
        const keys = body.response_format.json_schema.schema.required;
        const result = Object.fromEntries(keys.map(key => [key, '请核查末尾的销售额空值']));
        return route.fulfill({ headers, json: { choices: [{ message: { content: JSON.stringify(result) } }] } });
      }
      if (!url.startsWith(origin + '/')) {
        errors.push('意外的外部请求');
        return route.abort();
      }
      if (privateData.test(url + (req.postData() || ''))) errors.push('私有数据进入社区请求');
      if (url === origin + '/api/presence') return route.fulfill({ json: {} });
      if (url === origin + '/api/community') {
        const service = demo.forUser(req.headers()['x-demo-did']);
        if (req.method() === 'GET') return route.fulfill({ json: await service.read() });
        const input = req.postDataJSON();
        posts.push(input);
        return route.fulfill({ json: await service.execute(input) });
      }
      return route.continue();
    });

    const form = page.locator('.workspace'), report = form.locator('.results');
    const modal = page.locator('dialog[open]');
    const field = name => form.locator('[name=' + name + ']');
    const click = (root, name) => root.getByRole('button', { name, exact: true }).click();
    async function evaluate(empty, ai = false) {
      const before = calls.length;
      await click(form, ai ? '发送并评估' : '开始评估');
      await report.locator('.metrics').first().waitFor();
      if (ai) await report.locator('.model-reason').first().waitFor();
      const result = await report.innerText();
      const records = empty ? count + empty : Math.floor((prefix - Buffer.byteLength(header)) / Buffer.byteLength(row));
      assert.match(result, empty ? /完整评估/ : /部分评估/);
      console.log(result.split('\n').find(line => line.includes('耗时')), ai ? '模拟模型' : '规则');
      assert.ok(result.includes('CSV · ' + records + ' 条'), result);
      assert.ok(result.includes((2 * records - empty) + '/' + (2 * records)), result);
      assert.doesNotMatch(result, privateData);
      if (!ai) return assert.equal(calls.length, before);
      const prompts = JSON.stringify(calls.slice(before));
      assert.match(prompts, new RegExp(records + '条记录'));
      assert.match(prompts, new RegExp('销售额有' + empty + '个空值'));
      assert.doesNotMatch(prompts, privateData);
      assert.doesNotMatch(prompts, /https?:\/\/|link-v1:|sha256:/);
    }

    await page.goto(origin);
    await openAssessment(page);
    await field('kind').selectOption('file');
    await click(form, '全选 / 清空');
    await form.locator('[name=checks][value=quality]').check();
    await field('model').selectOption('');
    await field('files').setInputFiles({ name: 'private-local.csv', mimeType: 'text/csv', buffer: local });
    await form.locator('.file-info small[title]').waitFor();
    await field('title').fill('销售额检查');
    await click(form, '开始评估');
    await report.locator('.metrics').first().waitFor();
    const sampled = await report.innerText();
    console.log(sampled.split('\n').find(line => line.includes('耗时')));
    assert.match(sampled,/部分评估.*耗时.*中间两处/);
    assert.equal(await report.locator('[data-local=quality]').count(),0);
    await field('fullScan').check();
    await evaluate(7);
    await field('fullScan').uncheck();
    await click(form, '大模型设置');
    await modal.locator('[name=protocol]').selectOption('schema');
    await modal.locator('[name=endpoint]').fill(model);
    await modal.locator('[name=modelId]').fill('test-chat');
    await click(modal, '保存并选用');
    assert.equal(calls.length, 0);
    await evaluate(7, true);
    console.log('本地 17 MiB CSV 先跨区抽样，手动全量与 AI 均覆盖全部记录，末尾 7 个空值已计入');

    await field('llm').selectOption('');
    await field('kind').selectOption('cloud');
    await field('url').fill(address);
    await click(form, '仅传链接');
    const fingerprint = 'link-v1:' + createHash('sha256').update('DataSovereign/link-v1\0' + address).digest('hex');
    await form.locator('.file-info small[title="' + fingerprint + '"]').waitFor();
    await field('title').fill('开放链接评估验收');
    await field('description').fill('按月汇总的销售记录');
    await field('price').fill('0.00001');
    assert.deepEqual(reads, []);
    await evaluate(0);
    const range = 'bytes=0-' + (prefix - 1);
    assert.deepEqual(reads, [range]);
    await field('llm').selectOption('user-llm');
    await evaluate(13, true);
    assert.deepEqual(reads, [range, undefined]);
    await field('llm').selectOption('');
    await evaluate(0);
    assert.deepEqual(reads, [range, undefined, range]);
    assert.deepEqual(posts, []);
    console.log('开放链接按 16 MiB 前缀、全文、前缀顺序切换，完整评估覆盖末尾 13 个空值');

    await click(form, '去社区发布');
    assert.equal(await modal.locator('[name=fingerprint]').inputValue(), fingerprint);
    assert.equal(await modal.locator('[name=delivery]').inputValue(), 'link');
    assert.ok(await modal.locator('[data-sample]').isDisabled());
    await click(modal, '确认发布');
    await page.locator('.grid').getByText('开放链接评估验收').waitFor();
    assert.deepEqual(posts.map(p => p.type), ['asset', 'list']);
    assert.ok(posts.every(p => p.fingerprint === fingerprint && !p.sample));
    assert.equal(posts[1].delivery, 'link');
    assert.deepEqual(reads, [range, undefined, range]);
    assert.doesNotMatch(JSON.stringify(posts), privateData);
    assert.deepEqual(errors, []);
    console.log('发布保留 link-v1 指纹，公开抽样已禁用，未向社区或模型发送链接和单元格');

    await openAssessment(page);
    await field('kind').selectOption('asset');
    await field('record').selectOption({ label:'开放链接评估验收' });
    await click(form, '全选 / 清空');
    await form.locator('[name=checks][value=quality]').check();
    await field('model').selectOption('');
    await field('llm').selectOption('');
    await evaluate(0);
    await field('llm').selectOption('user-llm');
    await evaluate(13, true);
    assert.deepEqual(reads.slice(-2), [range,undefined]);
    await field('includeCells').check();
    await field('kind').selectOption('repo');
    assert.ok(!(await field('includeCells').isChecked()));
    await field('url').fill(address);
    await click(form, '读取');
    await form.locator('.file-info small[title="' + fingerprint + '"]').waitFor();
    assert.equal(await field('delivery').inputValue(),'link');
    await field('llm').selectOption('');
    await evaluate(0);
    await field('llm').selectOption('user-llm');
    await evaluate(13, true);
    assert.deepEqual(reads.slice(3), [range,undefined,'bytes=0-2097151',range,undefined]);
    await field('llm').selectOption('');
    await field('fullScan').check();
    await evaluate(13);
    assert.equal(reads.at(-1),undefined);
    assert.equal(posts.length,2);
    assert.ok(!await form.locator('[data-local=stop]').isVisible());
    assert.deepEqual(errors, []);
    console.log('加密链接资产可重评，切换来源清除逐行发送选项，预读片段不会被当作原件或用于完整 AI 评估');
  } finally {
    await browser.close();
    demo.close();
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
