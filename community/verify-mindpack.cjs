// 用分支自带的示例，不访问日常经验库。先编译仓库内的 MindPack。
const { run, click, dialog, input, openCheckout, checkTerms } = require('./verify-rc2.cjs');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { tmpdir } = require('node:os');
const { once } = require('node:events');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const assert = require('node:assert/strict');
const origin = 'http://127.0.0.1:4789';
const marketPort = '4178';
const marketOrigin = 'http://127.0.0.1:' + marketPort;
const title = 'MindPack 单份交易验收';
const price = '1000000';
const cloud = process.argv.includes('--cloud');

async function checkZip(bytes) {
  const file = new File([bytes], 'mindpack-dataset.zip');
  const { datasetMembers } = await import('./src/dataset-members.js');
  const { readFile } = await import('./src/source.js');
  const { assess } = await import('./src/assessment.js');
  const source = await readFile(file);
  assert.match(source.fingerprint, /^dataset-v1:/);
  const members = await Array.fromAsync(datasetMembers(file));
  assert.equal(members.length, 6);
  const meta = JSON.parse(await members.find(f => f.name.endsWith('/unit.json')).text());
  assert.equal(meta.source_ref.session_id, '');
  assert.equal(meta.source_ref.source_file_hash, '');
  const result = await assess({ did:'s', demands:[], listings:[] }, {
    source, asset:{ fingerprint:source.fingerprint, title }, checks:new Set(['quality']),
    terms:{ license:'use', mode:'bundle', delivery:'key', price },
  });
  assert.equal(result.coverage.partial, false);
  assert.equal(result.coverage.missed, 0);
  assert.equal(result.quality.members.length, 6);
  return source.fingerprint;
}

async function checkMarket({ page, service }) {
  const mp = await page();
  await mp.goto(origin);
  await mp.locator('[data-a=go][data-v=connect]').click();
  await click(mp, '上架到社区');
  const boxes = mp.locator('[name=unitForSale]');
  assert.equal(await boxes.count(), 2);
  await mp.locator('[name=unitForSale][value^=exp_]').check();
  await mp.locator('#marketGroup').fill('联调验收');
  assert.equal(await mp.locator('#marketHost').inputValue(), marketOrigin);
  const errors = [];
  async function send() {
    const popup = mp.waitForEvent('popup');
    await click(mp, '交接已选经验');
    const s = await popup;
    s.setDefaultTimeout(15000);
    s.on('pageerror', e => errors.push(e.message));
    s.on('request', r => {
      if (/source_file_hash|example\.org\/private/.test(r.postData() || '')) errors.push('原件或地址泄漏');
    });
    await dialog(s).getByText(/来自 MindPack/).waitFor();
    assert.equal(new URL(s.url()).hash, '');
    const backup = dialog(s).getByRole('link', { name: '下载本次原件 ZIP' });
    assert.match(await backup.getAttribute('href'), /^blob:/);
    const [download] = await Promise.all([
      s.waitForEvent('download', { timeout: 60000 }),
      backup.click(),
    ]);
    return [s, await readFile(await download.path())];
  }
  const [cancel, previous] = await send();
  await click(dialog(cancel), '取消');
  await mp.getByText('已取消', {exact:true}).waitFor();
  await cancel.close();
  const initial = await service.read();
  assert.equal(initial.assets.length, 0);
  const [s, bytes] = await send();
  assert.deepEqual(bytes, previous);
  const fingerprint = await checkZip(bytes);
  await input(dialog(s),'title').fill(title);
  await input(dialog(s),'price').fill('0.01');
  await dialog(s).locator('[data-sample]').check();
  await input(dialog(s),'sampleRate').fill('20');
  const preview = await dialog(s).locator('pre.sample-content').textContent();
  assert.ok(preview.length && !/^[a-f0-9]+$/.test(preview));
  await click(dialog(s),'确认发布');
  await mp.locator('#marketStatus').filter({hasText:'已发布'}).waitFor();
  await s.locator('.grid').getByText(title).waitFor();
  await s.waitForFunction(async () => (await (await fetch('/api/community')).json()).listings.some(l => l.online));
  const original = await service.read();
  const listing = original.listings[0];
  assert.equal(original.assets.length, 1);
  assert.equal(listing.fingerprint, fingerprint);
  assert.equal(await mp.locator('#marketStatus').innerText(), '已发布 · 挂单编号 ' + listing.id);
  assert.equal(listing.title, title);
  assert.ok(listing.tags.includes('合集·联调验收'));
  assert.equal(listing.sample.unit, '行');
  const [second, again] = await send();
  assert.deepEqual(again,bytes);
  await input(dialog(second),'title').fill('同一经验另一标题');
  await input(dialog(second),'price').fill('0.01');
  await click(dialog(second),'确认发布');
  await second.locator('.grid').getByText('同一经验另一标题').waitFor();
  await second.close();
  const repeated = await service.read();
  assert.deepEqual(repeated.assets,original.assets);
  assert.equal(repeated.listings.filter(l => l.fingerprint === fingerprint).length,2);
  assert.ok(repeated.listings.every(l => l.offchain));
  assert.equal(repeated.chain.height,initial.chain.height);
  console.log('已核对重复打包、取消、六成员评估、样本、指纹和在线状态', fingerprint);
  const b = await page('测试买家', true);
  const card = b.locator('.grid .card').filter({ hasText:title });
  await card.locator('[data-action=sample]').click();
  assert.equal(await dialog(b).locator('pre.sample-content').textContent(),preview);
  await b.keyboard.press('Escape');
  await s.goto('about:blank');
  await click(card,'发起交易');
  await click(dialog(b),'创建订单');
  async function cloudChoice(p) {
    await p.locator('.trade [data-action=transfer]').click();
    await click(dialog(p),'云盘密文');
  }
  if (cloud) {
    await cloudChoice(b);
    await dialog(b).getByText(/已登记本机接收公钥/).waitFor();
    await b.goto('about:blank');
  }
  await s.goto(marketOrigin + '/');
  await click(s,'我的交易');
  if (cloud) {
    await s.locator('.trade').getByText(/买家已登记接收公钥/).waitFor();
    await cloudChoice(s);
    const download = s.waitForEvent('download');
    await dialog(s).getByText('下载本单密文').click();
    const upload = await download;
    assert.match(upload.suggestedFilename(), /\.dsenc$/);
    const cipher = await readFile(await upload.path());
    assert.ok(!cipher.includes('manifest.json'));
    // 模拟独立存储，买家必须通过浏览器取回附件。拦截整个域名，测试不向外站发出请求。
    const downloads = [];
    await b.context().route('https://example.org/**', async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      downloads.push([request.method(), path, request.headers().referer]);
      if (path !== '/private/1') return route.fulfill({ status: 410, contentType: 'text/html; charset=utf-8', body: '<p>已失效</p>' });
      return route.fulfill({ contentType: 'application/octet-stream',
        headers: { 'Content-Disposition': 'attachment; filename="sale.dsenc"' }, body: cipher });
    });
    let received;
    // 买家已读后原链接失效。换地址要再次提醒，只重发地址，原密文仍可验证。
    for (const revision of [0,1]) {
      if (revision) {
        await b.goto('about:blank');
        await s.goto(marketOrigin + '/');
        await click(s,'我的交易');
        await cloudChoice(s);
      }
      const url = 'https://example.org/private/' + revision;
      await dialog(s).locator('[type=url]').fill(url);
      await click(dialog(s),'签单并发送地址');
      await dialog(s).getByText(/已发送加密地址/).waitFor();
      await s.goto('about:blank');
      await b.goto(marketOrigin + '/');
      await b.locator('nav [data-id=trades] .notice-count').filter({hasText:/^1$/}).waitFor();
      await click(b,'我的交易');
      await b.locator('.trade').getByText(/云盘密文地址已发送/).waitFor();
      await cloudChoice(b);
      const link = dialog(b).locator('a[target=_blank]');
      await link.waitFor();
      assert.match(await dialog(b).innerText(), /\.dsenc[\s\S]*\.mpenc/);
      assert.equal(await link.getAttribute('href'),url);
      if (!revision) {
        const [expired, response] = await Promise.all([
          b.context().waitForEvent('page'), b.context().waitForEvent('response', r => r.url() === url), link.click(),
        ]);
        assert.equal(response.status(), 410);
        await expired.close();
        assert.equal((await service.read()).trades[0].status,'ordered');
      } else {
        const [file] = await Promise.all([b.waitForEvent('download'), link.click()]);
        assert.equal(file.suggestedFilename(), 'sale.dsenc');
        received = await readFile(await file.path());
        assert.deepEqual(received, cipher);
        assert.deepEqual(downloads.filter(([,path]) => path.startsWith('/private/')),
          [['GET','/private/0',undefined], ['GET','/private/1',undefined]]);
        console.log('模拟存储已检查旧址失效、换址提醒、无来源地址、浏览器下载 .dsenc 和逐字节比对');
      }
    }
    await s.close();
    const setCipher = buffer => dialog(b).locator('[type=file]').setInputFiles({
      name:'sale.dsenc',mimeType:'application/octet-stream',buffer });
    const tampered = Buffer.from(received);
    tampered[0] ^= 1;
    await setCipher(tampered);
    await click(dialog(b),'核验密文');
    await dialog(b).getByText(/密文校验失败/).waitFor();
    assert.equal((await service.read()).trades[0].status,'ordered');
    await setCipher(received);
    await click(dialog(b),'核验密文');
  } else {
    await openCheckout(b);
    await s.locator('.trade').getByText(/已发送/).first().waitFor();
    await s.close();
  }
  await click(dialog(b),'确认锁款');
  await dialog(b).getByText(/领取交易已确认/).waitFor();
  await click(dialog(b),'返回交易');
  await b.getByText(/货款已结清/).waitFor();
  assert.equal(await b.getByRole('button',{name:'评价对方'}).count(),0);
  await click(b,'核验原件');
  const saved = b.waitForEvent('download');
  await dialog(b).getByText('保存到本机').click();
  assert.deepEqual(await readFile(await (await saved).path()),bytes);
  await b.keyboard.press('Escape');
  await click(b,'评价对方');
  await input(dialog(b),'score').selectOption('5');
  await input(dialog(b),'text').fill('经验包与原件一致');
  await click(dialog(b),'提交评价');
  await b.locator('.trade').getByText('经验包与原件一致').waitFor();
  const { trades:[trade], reviews:[review] } = await service.read();
  assert.equal(review.tradeId, trade.id);
  assert.ok(trade.delivered && trade.settlement === 'claimed');
  checkTerms(trade);
  assert.deepEqual(errors,[]);
  return { cloud, size:bytes.length, fingerprint, list:listing.id, lock:trade.lockTxId, claim:trade.txId, review:review.id };
}

async function verify() {
  const dir = await mkdtemp(join(tmpdir(),'ds-mindpack-'));
  const mp = resolve(process.argv[3]);
  const load = name => import(pathToFileURL(join(mp,'dist',name+'.js')));
  const home = process.env.HOME;
  const originalMarketPort = process.env.WEB3AI_MARKET_PORT;
  process.env.HOME = dir;
  process.env.MINDPACK_HOME = dir;
  process.env.WEB3AI_MARKET_PORT = marketPort;
  let server;
  try {
    const { ExperienceVault } = await load('storage/vault');
    const vault = new ExperienceVault(join(dir,'vault'));
    const examples = new ExperienceVault(join(mp,'examples/sample-asset-pack'));
    const id = examples.listUnits()[0].unit_id;
    for (const key of [id, 'other','pending','private']) {
      const item = examples.getUnitBundle(id);
      item.metadata.unit_id = item.trajectory.unit_id = item.redactionReport.unit_id = key;
      if (key === 'private') item.metadata.privacy.level = 'private';
      // 固定示例版本时间，两条交付路径要使用同一份原件。
      if (key !== 'pending') {
        item.metadata.review_status = 'approved';
        item.metadata.privacy.user_approved = item.redactionReport.user_reviewed = true;
      }
      vault.saveUnit(item);
    }
    server = (await load('web/server')).startWebServer(4789);
    await once(server,'listening');
    const pack = (ids,source = origin) => fetch(origin+'/api/xchain/community/pack',{
      method:'POST',headers:{'Content-Type':'application/json',Origin:source},body:JSON.stringify({ids}) });
    for (const ids of [[],['private'],['pending'],[id,id],['../x'],[id,'unknown']]) assert.equal((await pack(ids)).status,400);
    assert.equal((await pack([id],'http://127.0.0.1:4173')).status,403);
    const multi = await (await pack([id,'other'])).formData();
    assert.equal([...multi].length,11);
    assert.equal(JSON.parse(await multi.get('manifest.json').text()).stats.units_count,2);
    await run(checkMarket, marketPort);
  } finally {
    server?.close();
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    if (originalMarketPort === undefined) delete process.env.WEB3AI_MARKET_PORT;
    else process.env.WEB3AI_MARKET_PORT = originalMarketPort;
    await rm(dir,{recursive:true,force:true});
  }
}
verify().catch(e => { console.error(e); process.exitCode = 1; });
