const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { mkdir } = require('node:fs/promises');
const { resolve } = require('node:path');

const isolated = process.argv.includes('--isolated') || process.argv.includes('--lite');
const lite = process.argv.includes('--lite');
const market = 'http://127.0.0.1:' + (lite ? '4179' : isolated ? '4178' : '4173');
const tool = 'http://127.0.0.1:' + (lite ? '4788' : '4789');
const screenshots = resolve(__dirname, '..', '.stage', 'screenshots');

async function main() {
  await mkdir(screenshots, { recursive: true });
  const browser = await chromium.launch(process.env.WALLET_QA_CHROME ? { executablePath: process.env.WALLET_QA_CHROME } : { channel: 'chrome' });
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
        assert.equal(await nav.locator('#ws-tools,[data-ws=assess],[data-ws=wallet]').count(), 0);
        assert.deepEqual(await nav.locator(':scope > a').allTextContents(), ['数据市场','xChain']);
        const panel = await nav.boundingBox();
        assert.equal(panel.x, 0);
        assert.equal(panel.y, 0);
        assert.equal(panel.height, viewport.height);
        assert.equal(await nav.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(22, 38, 64)');
        if (narrow) {
          if (file === 'market') await shot('drawer');
          await page.keyboard.press('Escape');
          assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
          assert.ok(await toggle.evaluate(el => document.activeElement === el));
        } else {
          assert.ok((await page.locator('main').boundingBox()).x >= panel.width);
        }
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        assert.ok(overflow <= 1, label + ' horizontal overflow at ' + viewport.width + 'px: ' + overflow);
      }

      await page.goto(market + '/#assess');
      const marketTabs = page.locator('.page:not([inert]) nav [data-action=tab]');
      await marketTabs.first().waitFor();
      assert.deepEqual(await marketTabs.evaluateAll(tabs => tabs.map(t => t.dataset.id)), ['plaza','demands','trades']);
      assert.equal(new URL(page.url()).hash, '');
      assert.equal(await page.locator('.assessment,[data-action^=assess]').count(), 0);
      await inspect('数据市场', 'market');
      if (lite) {
        assert.equal(await page.locator('.session select').count(),0);
        await page.locator('[data-wallet-connect]').click();
        const panel=page.locator('[data-plugin-panel]');
        assert.equal(await panel.locator('a[download]').getAttribute('href'),'/wallet-extension.zip');
        await panel.locator('[data-connect-now]').click();
        await panel.locator('[role=status]').filter({hasText:'Chrome'}).waitFor();
        await panel.getByRole('button',{name:'关闭'}).click();
        await panel.waitFor({state:'hidden'});
        await page.getByRole('button',{name:'发布数据',exact:true}).click();
        const publish=page.locator('dialog[open] [data-source-picker]');
        assert.deepEqual(await publish.locator('[data-source]').allTextContents(),['本地文件或文件夹','开放链接']);
        await page.keyboard.press('Escape');
      }
      const link = page.locator('.market-title a[data-mindpack-entry]');
      assert.equal(await link.getAttribute('href'), tool + '/');
      assert.equal(await link.textContent(), 'MindPack');
      const [pack] = await Promise.all([page.waitForEvent('popup'),link.click()]);
      pack.on('pageerror', error => errors.push(error.message));
      await pack.locator('.stage header').waitFor();
      assert.equal(new URL(pack.url()).origin, tool);
      assert.equal(await pack.title(), 'MindPack · 个人 AI 经验资产库');
      assert.equal(await pack.evaluate(() => window.opener === null), true);
      assert.equal(await pack.locator('.workspace-bar, .refine-nav').count(),0);
      assert.equal(await pack.locator('.market-back').getAttribute('href'),market+'/');
      assert.equal(await pack.evaluate(() => performance.getEntriesByType('resource').some(e => e.name.endsWith('/api/onboarding/checkup'))), false);
      await pack.screenshot({ path:resolve(screenshots, name + '-mindpack.png') });
      const aside = pack.locator('#app > aside');
      const collapse = pack.locator('header [data-a=collapse]');
      async function showNav() {
        if (!await aside.isVisible()) await collapse.click();
        await aside.waitFor();
      }
      if (await aside.isVisible()) {
        await collapse.click();
        await aside.waitFor({state:'hidden'});
      }
      for (const key of ['library','sessions','connect','discover']) {
        await showNav();
        await aside.locator('nav [data-v=' + key + ']').click();
        await aside.locator('nav .current[data-v=' + key + ']').waitFor({state:'attached'});
        if (viewport.width <= 860) await aside.waitFor({state:'hidden'});
        assert.ok(await pack.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), key + ' overflow');
      }
      for (const key of ['search','openSettings','openVaultMgr']) {
        if (key !== 'search') await showNav();
        await pack.locator('[data-a=' + key + ']').click();
        await pack.locator('dialog[open]').waitFor();
        await pack.keyboard.press('Escape');
        await pack.locator('dialog[open]').waitFor({state:'hidden'});
      }
      await showNav();
      await aside.locator('.market-back').click();
      await pack.locator('.market-title').waitFor();
      assert.equal(pack.url(),market+'/');
      await pack.close();
      const before = snapshots;
      const response = page.waitForResponse(market + '/api/chain-status');
      await go('xChain');
      const status = await (await response).json();
      assert.deepEqual(Object.keys(status).sort(), ['height', 'mode']);
      assert.equal(status.mode, isolated ? 'isolated' : 'demo');
      const statusUrl = market + '/api/chain-status';
      assert.equal((await page.request.post(statusUrl)).status(), lite ? 403 : 405);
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
      console.log(name + ' sidebar, standalone MindPack, disabled assessment route, dialogs, layout, status only, settings, 503, invalid height and automatic recovery passed');
    }
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
