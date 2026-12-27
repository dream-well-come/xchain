const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { mkdir } = require('node:fs/promises');
const { resolve } = require('node:path');

const isolated = process.argv.includes('--isolated');
const market = 'http://127.0.0.1:' + (isolated ? '4178' : '4173');
const screenshots = resolve(__dirname, '..', 'screenshots');

async function main() {
  await mkdir(screenshots, { recursive: true });
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    for (const [name, viewport] of Object.entries({
      desktop: { width: 1440, height: 1000 },
      mobile: { width: 390, height: 840 },
    })) {
      const page = await browser.newPage({ viewport });
      const errors = [];
      let snapshots = 0;
      page.on('pageerror', error => errors.push(error.message));
      page.on('request', request => {
        if (new URL(request.url()).pathname === '/api/community') snapshots++;
        if (new URL(request.url()).pathname === '/api/onboarding/checkup') errors.push('首次访问触发了本机体检');
      });
      const nav = page.getByRole('navigation', { name: 'Web3AI 工作台' });

      const toggle = page.locator('[data-ws-open]');
      const narrow = viewport.width <= 840;
      const shot = file => page.screenshot({
        path: resolve(screenshots, [isolated ? 'rc2' : 'demo', name, file].join('-') + '.png'),
      });
      async function reveal() {
        if (narrow && !await nav.isVisible()) await toggle.click();
        await nav.waitFor();
      }
      async function go(label) {
        await reveal();
        await nav.getByRole('link', { name: label, exact: true }).click();
        if (narrow) await nav.waitFor({ state: 'hidden' });
      }
      async function inspect(label, file) {
        assert.equal(await toggle.isVisible(), narrow);
        assert.equal(await nav.isVisible(), !narrow);
        await shot(file);
        await reveal();
        assert.equal(await nav.locator('[aria-current=page]').textContent(), label);
        assert.deepEqual(await nav.locator('#ws-tools a').allTextContents(), ['数据提炼','数据评估']);
        assert.deepEqual(await nav.locator(':scope > a').allTextContents(), ['数据市场','我的钱包','xChain']);
        const panel = await nav.boundingBox();
        assert.equal(panel.x, 0);
        assert.equal(panel.y, 0);
        assert.equal(panel.height, viewport.height);
        assert.equal(await nav.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(22, 38, 64)');
        const group = nav.getByRole('button', { name: '数据工具' });
        await group.click();
        assert.equal(await nav.locator('#ws-tools').isVisible(), false);
        await group.click();
        assert.equal(await nav.locator('#ws-tools').isVisible(), true);
        if (narrow) {
          if (file === 'mindpack') await shot('drawer');
          await page.keyboard.press('Escape');
          assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
          assert.ok(await toggle.evaluate(el => document.activeElement === el));
        } else {
          assert.ok((await page.locator('main').boundingBox()).x >= panel.width);
        }
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        assert.ok(overflow <= 1, label + ' horizontal overflow at ' + viewport.width + 'px: ' + overflow);
      }

      await page.goto(market);
      const marketTabs = page.locator('.page:not([inert]) nav [data-action=tab]');
      const assessment = page.locator('.page:not([inert]) .workspace');
      const title = assessment.locator('[name=title]');
      await marketTabs.first().waitFor();
      assert.deepEqual(await marketTabs.evaluateAll(tabs => tabs.map(t => t.dataset.id)), ['plaza','demands','trades']);
      await inspect('数据市场', 'market');
      await go('数据评估');
      await assessment.waitFor();
      assert.equal(new URL(page.url()).hash, '#assess');
      assert.equal(await marketTabs.count(), 0);
      await inspect('数据评估', 'assess');
      await assessment.locator('[name=kind]').selectOption('file');
      await assessment.locator('[name=files]').setInputFiles({
        name: 'sample.csv', mimeType: 'text/csv', buffer: Buffer.from('region,count\nA,1\nB,2'),
      });
      await assessment.locator('.file-info').filter({ hasText: /sha256/ }).waitFor();
      await title.fill('侧栏切换测试');
      await go('数据市场');
      await marketTabs.first().waitFor();
      await page.goBack();
      await assessment.waitFor();
      assert.equal(await title.inputValue(), '侧栏切换测试');
      assert.equal(await assessment.locator('[name=files]').evaluate(el => el.files[0].name), 'sample.csv');
      await page.goForward();
      await marketTabs.first().waitFor();
      await go('数据评估');
      await assessment.waitFor();
      assert.equal(await title.inputValue(), '侧栏切换测试');
      await page.reload();
      await assessment.waitFor();
      assert.equal(await page.title(), '数据评估 · Web3AI');
      await go('数据提炼');
      await page.locator('#app main').waitFor();
      assert.equal(new URL(page.url()).port, '4789');
      assert.equal(await page.title(), '数据提炼 · Web3AI');
      assert.doesNotMatch(await page.locator('#app').innerText(), /经验库|MindPack/);
      await inspect('数据提炼', 'mindpack');
      for (const key of ['library','sessions','connect','discover']) {
        await page.locator('.refine-nav [data-v=' + key + ']').click();
        await page.locator('.refine-nav .current[data-v=' + key + ']').waitFor();
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), key + ' overflow');
      }
      for (const key of ['search','openSettings','openVaultMgr']) {
        await page.locator('header [data-a=' + key + ']').click();
        await page.locator('dialog[open]').waitFor();
        await page.keyboard.press('Escape');
        await page.locator('dialog[open]').waitFor({state:'hidden'});
      }
      await go('数据评估');
      await assessment.waitFor();
      assert.equal(page.url(), market + '/#assess');
      await go('数据提炼');
      await page.locator('#app main').waitFor();
      await go('我的钱包');
      await page.locator('#wallet-status[data-state=ready]').waitFor();
      assert.equal(new URL(page.url()).origin, market);
      await inspect('我的钱包', 'wallet');
      const before = snapshots;
      const response = page.waitForResponse(market + '/api/chain-status');
      await go('xChain');
      const status = await (await response).json();
      assert.deepEqual(Object.keys(status).sort(), ['height', 'mode']);
      assert.equal(status.mode, isolated ? 'isolated' : 'demo');
      const statusUrl = market + '/api/chain-status';
      assert.equal((await page.request.post(statusUrl)).status(), 405);
      const foreign = await page.request.get(statusUrl, { headers: { Origin: 'https://example.org' } });
      assert.equal(foreign.status(), 403);
      await page.waitForFunction(() => document.querySelector('#chain-mode')?.textContent !== '—');
      assert.equal(new URL(page.url()).origin, market);
      assert.equal(await page.locator('#chain-mode').textContent(), isolated ? '本机隔离链' : '本地演示');
      const height = await page.locator('#chain-height').textContent();
      if (isolated) assert.ok(Number(height.replaceAll(',', '')) > 0, 'expected a live height');
      else assert.equal(height, '—');
      await inspect('xChain', 'chain');

      const interval = page.locator('#chain-interval');
      const endpoint = '**/api/chain-status';
      await interval.selectOption('0');
      await page.reload();
      await page.waitForFunction(() => document.querySelector('#chain-mode')?.textContent !== '—');
      assert.equal(await interval.inputValue(), '0');
      assert.notEqual(await page.locator('#chain-time').textContent(), '—');
      await page.route(endpoint, route => route.fulfill({ status: 503, body: '{}' }));
      await page.getByRole('button', { name: '刷新状态' }).click();
      await page.getByRole('status').filter({ hasText: '无法读取节点状态' }).waitFor();
      assert.equal(await page.locator('#chain-height').textContent(), '—');
      assert.match(await page.locator('#chain-note').innerText(), /点击/);
      await page.unroute(endpoint);
      await page.route(endpoint, route => route.fulfill({ json: { mode: 'isolated', height: -1 } }));
      const invalid = page.waitForResponse(market + '/api/chain-status');
      await page.getByRole('button', { name: '刷新状态' }).click();
      await invalid;
      await page.locator('#chain-message[data-state=offline]').waitFor();
      await page.unroute(endpoint);
      await interval.selectOption('15');
      assert.match(await page.locator('#chain-note').innerText(), /自动重试/);
      await page.getByRole('status').filter({ hasText: isolated ? '节点连接已恢复' : '演示服务可用' }).waitFor();
      assert.equal(snapshots, before, 'status page should never fetch community snapshots');
      assert.equal(await page.locator('#chain-height').textContent(), height);
      await go('数据市场');
      await page.locator('.ds header').waitFor();
      assert.deepEqual(errors, []);
      await page.close();
      console.log(name + ' sidebar, nested tools, history, draft, refinement tabs, dialogs, layout, status only, settings, 503, invalid height and automatic recovery passed');
    }
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
