const { openAssessment, marketTab } = require('./verify-workspace.cjs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { readFile } = require('node:fs/promises');
const { once } = require('node:events');

// 自建隔离的 HTTP 服务，两端没有共享 sessionStorage、IndexedDB 或文件系统通道。
async function verify() {
  process.env.PORT = process.env.TRANSFER_TEST_PORT || '4191';
  const { serveDemo } = await import('./demo/server.js');
  const { createDemo } = await import('./demo/adapter.js');
  const { datasetFile } = await import('./src/fingerprint.js');
  const demo = createDemo(), server = serveDemo(demo);
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + process.env.PORT;
  let browser, buyer, seller;
  try {
    browser = await chromium.launch({ channel: 'chrome' });
    seller = await browser.newPage();
    buyer = await browser.newPage({ viewport: { width: 390, height: 820 } });
    const errors = [], posts = [], urls = [];
    const click = (root, name) => root.getByRole('button', { name, exact: true }).click();
    const dialog = p => p.locator('dialog[open]');
    const setup = (p, name) => p.locator('.workspace [name=' + name + ']');
    const file = (name, data) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(data) });
    const active = p => p.locator('.trade').first();
    for (const p of [seller, buyer]) {
      p.setDefaultTimeout(18000);
      p.on('pageerror', e => errors.push(e.message));
      p.on('request', req => {
        urls.push(req.url());
        if (req.postData()) posts.push(req.postData());
        if (req.postData()?.includes('"publicKey"') && !req.url().endsWith('/api/signals')) errors.push('公钥出现在非信令请求中');
      });
      await p.goto(origin);
      await p.locator('.grid').waitFor();
    }
    await buyer.locator('.switch select').selectOption('did:demo:lab');
    await buyer.locator('.account[data-id="did:demo:lab"]').waitFor();
    await buyer.evaluate(() => {
      const send = RTCDataChannel.prototype.send;
      window.offsets = [];
      RTCDataChannel.prototype.send = function(data) {
        if (typeof data === 'string') {
          const msg = JSON.parse(data);
          if (msg.type === 'hello' && window.badAuth) {
            window.badAuth = false;
            return send.call(this, JSON.stringify({ ...msg, mac: '' }));
          }
          if (msg.type === 'offset') window.offsets.push(msg.offset);
          if (msg.type === 'stored' && window.cut) {
            window.cut = false;
            this.close();
            return;
          }
        }
        return send.call(this, data);
      };
    });

    const first = file('secretA.txt', 'SECRET-RAW-MARKER\n' + 'abc'.repeat(400000) + '\n' + '公开示例\n'.repeat(97));
    const second = file('secretB.txt', 'SECRET-RAW-END\n');
    for (const kind of ['dataset','stream','file']) {
      const title = '测试交付-' + kind;
      await openAssessment(seller);
      await setup(seller, 'kind').selectOption(kind === 'stream' ? kind : 'file');
      const files = kind === 'dataset' ? [second, first] : [second];
      await setup(seller, 'files').setInputFiles(files);
      if (kind === 'dataset') await setup(seller, 'member').selectOption('dataset');
      await seller.locator('.file-info small[title]').waitFor();
      if (kind === 'stream') {
        const before = await seller.locator('.file-info small').getAttribute('title');
        await setup(seller, 'part').setInputFiles(first);
        await seller.locator('.file-info small:not([title="' + before + '"])').waitFor();
      }
      await setup(seller, 'title').fill(title);
      await setup(seller, 'description').fill('公开描述');
      await setup(seller, 'price').fill('0.000002');
      await click(seller, '去社区发布');
      const publish = dialog(seller);
      assert.equal(await publish.locator('[name=sampleUrl]').count(), 0);
      await publish.locator('[data-sample]').check();
      let sample;
      if (kind === 'dataset') {
        await publish.locator('[name=sampleRate]').fill('1');
        sample = await publish.locator('.sample-preview pre').filter({ hasText: /^公开示例$/ }).textContent();
      } else await publish.locator('[data-sample]').uncheck();
      const presence = seller.waitForResponse(r => r.url().endsWith('/api/presence') && r.ok());
      await click(publish, '确认发布');
      await seller.locator('.grid').waitFor();
      await presence;
      await marketTab(buyer, '数据广场');
      await click(buyer, '刷新记录');
      const card = buyer.locator('.grid .card').filter({ hasText: title });
      await card.waitFor();
      assert.match(await card.innerText(), /卖家设备近期在线/);
      assert.equal(await card.locator('a').count(), 0);
      if (kind === 'dataset') {
        await card.locator('[data-action=sample]').click();
        assert.equal(await dialog(buyer).locator('pre.sample-content').textContent(), sample);
        await click(dialog(buyer), '关闭');
        // 再次发布时从本机加密副本取样，切换资产后不能带出上次的样本。
        await click(seller, '发布数据');
        const f = dialog(seller).locator('[name=fingerprint]');
        const existing = await f.inputValue();
        await f.selectOption({ label: title });
        await dialog(seller).locator('[data-sample]').check();
        await dialog(seller).locator('[name=sampleRate]').fill('1');
        assert.equal(await dialog(seller).locator('.sample-preview pre').textContent(), sample);
        await f.selectOption(existing);
        assert.equal(await dialog(seller).locator('.sample-preview pre').count(), 0);
        assert.ok(!await dialog(seller).locator('[data-sample]').isChecked());
        assert.ok(await dialog(seller).locator('[name=sampleRate]').isDisabled());
        await click(dialog(seller), '取消');
      } else assert.equal(await card.locator('[data-action=sample]').count(), 0);
      await click(card, '发起交易');
      await dialog(buyer).locator('footer .primary').click();
      await active(buyer).getByText(title).waitFor();
      await click(seller, '我的交易');
      await active(seller).getByText(title).waitFor();
      if (kind === 'stream') {
        // 丢失本机存储时，卖方必须重新提供能通过指纹核对的文件。
        await seller.evaluate(async () => {
          const { sellerId } = await import('/src/vault.js');
          const state = await (await fetch('/api/community')).json();
          const req = indexedDB.open('ds-local-v1');
          await new Promise((resolve, reject) => {
            req.onsuccess = () => {
              const tx = req.result.transaction('files', 'readwrite');
              tx.objectStore('files').delete(sellerId(state.did, state.listings[0].fingerprint));
              tx.oncomplete = resolve;
              tx.onabort = reject;
            };
          });
        });
        await click(active(seller), '发送数据');
        await dialog(seller).locator('[type=file]').setInputFiles(second);
        await click(dialog(seller), '连接并发送');
        await dialog(seller).getByText(/文件与挂单指纹不符/).waitFor();
        await seller.keyboard.press('Escape');
      }
      if (kind === 'file') {
        // 模拟买方已经本机解密验证，但签收请求尚未到达宿主。
        await buyer.route('**/api/transfer', async route => {
          if (route.request().postDataJSON().action === 'accept') return route.abort();
          return route.continue();
        });
      }
      const connect = async mode => {
        if (mode) await buyer.evaluate(flag => { window[flag] = true; }, mode);
        await click(active(buyer), '接收数据');
        await click(dialog(buyer), '开始接收');
        assert.doesNotMatch(await dialog(buyer).innerText(), /接收码/);
        await click(active(seller), '发送数据');
        if (kind === 'stream') await dialog(seller).locator('[type=file]').setInputFiles(
          file('recovered.txt', Buffer.concat([second.buffer, first.buffer])));
        assert.equal(await dialog(seller).locator('[name=code]').count(), 0);
        await click(dialog(seller), '连接并发送');
        if (mode) {
          await dialog(seller).locator('.error:not(:empty)').waitFor();
          if (mode === 'badAuth') assert.deepEqual(await buyer.evaluate(() => window.offsets), []);
          await dialog(buyer).locator('.error:not(:empty)').waitFor();
          for (const p of [seller, buyer]) await p.keyboard.press('Escape');
          assert.equal((await demo.forUser().read()).trades[0].status, 'ordered');
        } else if (kind === 'file') {
          for (const p of [buyer, seller]) {
            await dialog(p).locator('.error:not(:empty)').waitFor();
            await p.keyboard.press('Escape');
            await active(p).getByText(/已锁款/).waitFor();
          }
          assert.equal((await demo.forUser().read()).trades[0].delivered, false);
          await buyer.unroute('**/api/transfer');
          await click(active(buyer), '接收数据');
          await click(dialog(buyer), '重新签收');
          await dialog(buyer).getByText(/指纹校验通过/).waitFor();
          await click(seller, '刷新记录');
        } else {
          await dialog(buyer).getByText(/指纹校验通过/).waitFor();
          await dialog(seller).getByText(/买家已校验数据并签收/).waitFor();
          assert.equal((await demo.forUser().read()).trades[0].delivered, true);
        }
      };
      if (kind === 'dataset') {
        await connect('badAuth');
        await connect('cut');
      }
      await connect();
      const expected = kind === 'stream' ? Buffer.concat([second.buffer, first.buffer]) : kind === 'file' ? second.buffer
        : Buffer.from(await (await datasetFile(files.map(f => new File([f.buffer], f.name)))).arrayBuffer());
      if (kind === 'dataset') assert.deepEqual(await buyer.evaluate(() => window.offsets), [0, 524288]);
      async function checkDownload() {
        const downloaded = buyer.waitForEvent('download');
        await dialog(buyer).locator('a[download]').click();
        const result = await downloaded;
        assert.ok(expected.equals(await readFile(await result.path())), '下载内容应逐字节相同');
        assert.ok(!result.suggestedFilename().includes('secret'));
      }
      await checkDownload();
      for (const p of [seller, buyer]) {
        await p.keyboard.press('Escape');
        await active(p).getByText(/已交付/).waitFor();
      }
      await click(active(buyer), '下载数据');
      await checkDownload();
      await buyer.keyboard.press('Escape');
      assert.ok(await buyer.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await openAssessment(buyer);
      await setup(buyer, 'kind').selectOption('file');
      await setup(buyer, 'files').setInputFiles(file('renamed.bin', expected));
      await buyer.locator('.file-info .notice').filter({ hasText: /未获转售许可/ }).waitFor();
      if (kind !== 'file') assert.match(await buyer.locator('.file-info').innerText(), /字节相同/);
      assert.equal(await buyer.locator('.publish [data-local=publish]').count(), 0);
      console.log(kind, '传输、签收、重复下载及改名导入后限制转售通过', expected.length, 'bytes');
    }
    assert(!urls.some(u => !u.startsWith(origin)));
    assert.doesNotMatch(posts.join(''), /SECRET-RAW|secretA|secretB|dataset\.zip|privateKey|"code"\s*:|ciphertext/);
    assert.deepEqual(errors, []);
    console.log('独立浏览器、真实 WebRTC、无效握手拒绝、重选原件、断点续传、离线补签、公开样例及隐私检查通过');
  } catch (e) {
    for (const p of [seller, buyer]) if (p) console.error((await p.locator('body').innerText()).slice(-540));
    throw e;
  } finally {
    await browser?.close();
    server.close();
    demo.close();
  }
}
verify().catch(e => { console.error(e); process.exitCode = 1; });
