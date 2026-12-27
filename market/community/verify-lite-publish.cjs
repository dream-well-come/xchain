// 仅运行临时演示服务和无用户资料的 Chrome，上游地址不得被访问。
const assert = require('node:assert/strict');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { run, click, dialog, input } = require('./verify-rc2.cjs');

async function verify({ page, service }) {
  const p = await page();
  const modal = dialog(p);
  const origin = new URL(p.url()).origin;
  const requests = [], failures = [];
  await p.route('**/*', route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) {
      failures.push('存在外站请求');
      return route.abort();
    }
    if (/\/assessment(?:-page|-view)?\.js$/.test(url.pathname)) failures.push('加载了评估模块');
    if (/PRIVATE-|share\.example\.org/.test(request.url() + (request.postData() || ''))) failures.push('原件或地址外泄');
    if (url.pathname === '/api/community' && request.method() === 'POST') requests.push(request.postDataJSON());
    return route.continue();
  });
  await p.goto(origin + '/#assess');
  const active = tab => p.locator('.page:not([inert]) nav .active[data-id=' + tab + ']').waitFor();
  await active('plaza');
  assert.equal(new URL(p.url()).hash, '');
  for (const tab of ['demands','trades','plaza']) {
    await p.locator('nav [data-id=' + tab + ']').click();
    await active(tab);
    assert.equal(await p.locator('[data-ws=assess],[data-id=assess],[data-action^=assess],.assess-head').count(), 0);
    assert.doesNotMatch(await p.locator('body').innerText(), /数据评估|评估和匹配/);
  }
  await click(p, '发布数据');
  const submit = modal.locator('footer button.primary');
  const hash = modal.locator('[data-source-hash]');
  const delivery = input(modal, 'delivery');
  const url = modal.locator('[data-source-url]');
  const file = modal.locator('[data-source-file]');
  const source = modal.locator('[data-source-folder]');
  const status = modal.locator('.source-status');
  const sample = modal.locator('[data-sample]');
  assert.deepEqual(await modal.locator('[data-source]').allTextContents(), ['本地文件或文件夹','开放链接']);
  assert.ok(await submit.isDisabled());
  const raw = { name:'PRIVATE-daily.csv', mimeType:'text/csv', buffer:Buffer.from('day,amount\nPRIVATE-X,1\n2,5\n3,8\n4,9') };
  await file.setInputFiles({ ...raw, buffer:Buffer.alloc(0) });
  await status.filter({ hasText:'文件为空' }).waitFor();
  assert.ok(await submit.isDisabled());
  await file.setInputFiles(raw);
  await hash.filter({ hasText:'sha256:' }).waitFor();
  assert.equal(await input(modal,'title').inputValue(), '');
  await sample.check();
  await input(modal,'sampleRate').fill('50');
  await modal.locator('.sample-preview pre').waitFor();
  await click(modal, '开放链接');
  assert.ok(await submit.isDisabled() && await sample.isHidden() && !await sample.isChecked());
  assert.equal(await modal.locator('.sample-preview pre').count(), 0);
  await url.fill('https://127.0.0.1/test');
  await status.filter({ hasText:'HTTPS' }).waitFor();
  assert.ok(await submit.isDisabled());
  await url.fill('https://share.example.org/PRIVATE-data?k=1#download');
  await hash.filter({ hasText:'link-v1:' }).waitFor();
  assert.equal(await delivery.locator('option').count(), 1);
  assert.equal(await delivery.inputValue(), 'link');
  assert.ok(await submit.isEnabled());
  await url.clear();
  assert.ok(await submit.isDisabled());
  await click(modal, '本地文件或文件夹');
  assert.equal(await delivery.inputValue(), 'key');
  const dir = await mkdtemp(join(tmpdir(), 'lite-publish-'));
  try {
    await writeFile(join(dir, raw.name), raw.buffer);
    await writeFile(join(dir, 'PRIVATE-usage.txt'), 'PRIVATE-DATA');
    await source.setInputFiles(dir);
    await status.filter({ hasText:'已打包 2 个文件' }).waitFor();
    await hash.filter({ hasText:'dataset-v1:' }).waitFor();
    for (const width of [320,390,1440]) {
      await p.setViewportSize({ width,height:900 });
      assert.ok(await modal.evaluate(el => el.scrollWidth <= el.clientWidth + 1), '发布弹窗超出 ' + width);
    }
    const title = '测试文件夹数据';
    await input(modal, 'title').fill(title);
    await input(modal, 'summary').fill('公开说明');
    await input(modal, 'price').fill('0.01');
    await submit.click();
    await p.locator('.grid').getByText(title).waitFor();
    const listing = (await service.read()).listings.find(l => l.title === title);
    assert.match(listing.fingerprint, /^dataset-v1:/);
    assert.equal(listing.delivery,'key');
    assert.ok(!listing.sample);
    assert.deepEqual(requests.map(x => x.type), ['asset','list']);
    assert.deepEqual(failures, []);
    return { hiddenAssessment:true, sources:2, privateRequests:0, folderFiles:2, widths:[320,390,1440] };
  } finally {
    await rm(dir, { recursive:true, force:true });
  }
}

run(verify, '45588', true).catch(e => { console.error(e); process.exitCode = 1; });
