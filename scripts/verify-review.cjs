const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { mkdir } = require('node:fs/promises');

// 仅核对准备好的验收页面，不下单。
async function main() {
  const origin = 'http://127.0.0.1:4178';
  const screenshots = resolve(__dirname, '../screenshots');
  await mkdir(screenshots, { recursive: true });
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: width > 400 ? 1000 : 840 } });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('request', req => {
        if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/community') {
          errors.push('验收页面检查期间发生写入');
        }
      });
      await page.goto(origin);
      const status = await (await page.request.get(origin + '/api/chain-status')).json();
      assert.equal(status.mode, 'isolated');
      await page.locator('.switch select').selectOption({ label: '测试买家' });
      const cards = page.locator('.grid .card');
      await cards.locator('[data-action=buy]').nth(2).waitFor();
      assert.equal(await cards.count(), 3);
      const shot = async name => {
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.screenshot({ path: resolve(screenshots, 'review-' + name + '-' + width + '.png') });
      };
      await shot('market');
      const modal = page.locator('dialog[open]');
      for (const title of ['华东便利店月度销售表', '餐饮点评情感分析', '商圈客流分时记录']) {
        const card = cards.filter({ hasText: title });
        await card.locator('[data-action=sample]').click();
        const preview = modal.locator('pre.sample-content');
        assert.ok((await preview.innerText()).trim().length);
        await page.keyboard.press('Escape');
        await card.locator('[data-action=buy]').click();
        const evidence = modal.locator('[data-evidence]');
        assert.match(await evidence.innerText(), /锁款前/);
        assert.match(await evidence.innerText(), title.includes('餐饮') ? /结果文件指纹/ : /挂单指纹/);
        assert.ok(await modal.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        await page.keyboard.press('Escape');
      }
      await page.getByRole('button', { name: '需求广场', exact: true }).click();
      await cards.filter({ hasText: '华东便利店全年销售数据' }).waitFor();
      assert.equal(await cards.count(), 2);
      assert.deepEqual(errors, []);
      console.log(width + ' px · 3 份公开样本、下单前核验范围、2 条需求通过，无下单写入');
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
