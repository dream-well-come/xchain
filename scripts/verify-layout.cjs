const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const widths = [320, 360, 390, 640, 641, 800, 840, 841, 900, 992, 1024, 1100, 1280, 1366, 1440, 1920];
const market = 'http://127.0.0.1:' + (process.argv.includes('--isolated') ? '4178' : '4173');

async function run() {
  const browser = await chromium.launch({ channel: 'chrome' });
  const errors = [];
  try {
    const page = await browser.newPage();
    page.on('pageerror', e => errors.push(e.message));
    async function inspect(name) {
      const issues = [];
      for (const width of widths) {
        await page.setViewportSize({ width, height: 850 });
        const issuesAtWidth = await page.evaluate(() => {
          const issues = [];
          const nav = document.querySelector('.workspace-bar');
          const rail = nav.getBoundingClientRect();
          const compact = innerWidth <= 840;
          const toggle = document.querySelector('[data-ws-open]');
          const content = document.querySelector('main').getBoundingClientRect();
          if (!!toggle.clientWidth !== compact || !!rail.width === compact ||
              rail.right > content.left + 1 || rail.left !== 0) issues.push('sidebar');
          if (document.documentElement.scrollWidth > innerWidth + 1) issues.push('page overflow');
          for (const el of document.querySelectorAll('header button, .refine-head, .refine-nav, header .wrap, .grid .card, .workspace .setup, .chain-panel, .ws-group, .workspace-bar a')) {
            if (!el.offsetWidth) continue;
            const rect = el.getBoundingClientRect();
            if (rect.right > innerWidth + 1 || rect.left < -1 || el.scrollWidth > el.clientWidth + 2) {
              issues.push(el.className || el.tagName);
            }
          }
          return [...new Set(issues)];
        });
        if (issuesAtWidth.length) issues.push([width, issuesAtWidth]);
      }
      if (issues.length) errors.push([name, issues]);
      else console.log(name, widths.length, 'widths passed');
    }

    for (const [name, path, selector] of [
      ['market', '/', '.ds header nav'], ['assessment', '/#assess', '.workspace'],
      ['wallet', '/wallet.html', '#wallet-status[data-state=ready]'],
      ['chain', '/chain.html', '#chain-mode'], ['distill', 'http://127.0.0.1:4789/', '.refine-head'],
    ]) {
      await page.goto(new URL(path, market).href);
      await page.locator(selector).waitFor();
      await inspect(name);
    }
    for (const section of ['library', 'sessions', 'connect']) {
      await page.locator('.refine-nav [data-v=' + section + ']').click();
      await page.locator('.refine-nav .current[data-v=' + section + ']').waitFor();
      await inspect(section);
    }
    assert.deepEqual(errors, []);
    console.log('Checked widths in px', widths.join(', '));
  } finally {
    await browser.close();
  }
}
run().catch(e => { console.error(e); process.exitCode = 1; });
