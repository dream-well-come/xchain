const { openAssessment } = require('./verify-workspace.cjs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

// 使用独立社区实例，不在运行中的演示里保存记录。
async function verify() {
  const { createDemo } = await import('./demo/adapter.js');
  const { datasetFile, fingerprintOf } = await import('./src/fingerprint.js');
  const demo = createDemo();
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(9000);
    const posts = [], errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/api/presence', route => route.fulfill({ json: {} }));
    await page.route('**/api/community', async route => {
      const request = route.request(), service = demo.forUser(request.headers()['x-demo-did']);
      if (request.method() === 'GET') return route.fulfill({ json: await service.read() });
      const input = request.postDataJSON();
      posts.push(input);
      return route.fulfill({ json: await service.execute(input) });
    });
    const field = name => page.locator('.workspace [name=' + name + ']');
    const click = name => page.getByRole('button', { name, exact: true }).click();
    const part = (name, text) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
    const first = part('内部文件甲.txt', '私有样本\n'), second = part('内部文件乙.txt', '私有记录\n');
    const source = data => new File([data.buffer], data.name);
    const check = async (file, kind) => {
      const expected = await fingerprintOf(file, kind);
      await page.locator('.file-info small[title="' + expected + '"]').waitFor();
      return expected;
    };
    const publish = async fp => {
      await field('description').fill('公开描述');
      await field('price').fill('0.000001');
      await click('去社区发布');
      await click('确认发布');
      await page.locator('.grid').waitFor();
      assert.equal(posts.at(-1).type, 'list');
      assert.equal(posts.at(-1).fingerprint, fp);
    };
    await page.goto('http://127.0.0.1:' + (process.env.PORT || 4173));
    await openAssessment(page);
    await field('kind').selectOption('file');
    const ordinary = part('other.zip', 'PK普通文件');
    await field('files').setInputFiles(ordinary);
    await check(source(ordinary), 'sha256');
    const pack = await datasetFile([new File(['{"schema":"experience-asset-pack/0.1"}'], 'manifest.json'),
      new File(['私有样本\n经验卡'], 'experience.md')]);
    await field('files').setInputFiles({ name:'mindpack-dataset-001.zip', mimeType:pack.type,
      buffer:Buffer.from(await pack.arrayBuffer()) });
    await check(pack, 'dataset-v1');
    await field('title').fill('经验包');
    await click('开始评估');
    await page.locator('.results').getByText(/数据集 · 2 份/).waitFor();
    assert.equal(await page.locator('.results details summary').count(), 2);
    await field('files').setInputFiles([second, first]);
    await field('member').selectOption('dataset');
    const fp = await check(await datasetFile([source(first), source(second)]), 'dataset-v1');
    await field('title').fill('数据合集');
    await click('开始评估');
    await page.locator('.results').getByText(/数据集 · 2 份/).waitFor();
    assert.equal(await page.locator('.results details summary').count(), 2);
    await publish(fp);

    await openAssessment(page);
    await field('kind').selectOption('stream');
    await field('files').setInputFiles(first);
    await check(source(first), 'stream-v1');
    await field('title').fill('模拟流');
    await field('part').setInputFiles(second);
    const stream = await check(new File([first.buffer, second.buffer], first.name), 'stream-v1');
    assert.equal(await field('title').inputValue(), '模拟流');
    await click('开始评估');
    await page.locator('.results').getByText(/2 行/).first().waitFor();
    await publish(stream);
    assert.deepEqual(posts.map(p => p.type), ['asset', 'list', 'asset', 'list']);
    assert.doesNotMatch(JSON.stringify(posts), /私有|内部文件|dataset\.zip/);
    assert.deepEqual(errors, []);
    console.log('单选 ZIP 识别、整包与流快照指纹、追加、评估、发布和原文路径隔离通过');
  } finally {
    await browser.close();
    demo.close();
  }
}
verify().catch(e => { console.error(e); process.exitCode = 1; });
