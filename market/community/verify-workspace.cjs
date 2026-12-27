// 只切换工作台的一级入口。卡片、报价上的情境评估仍须点击对应记录内的按钮。
const assert = require('node:assert/strict');

async function openWorkspace(page, section) {
  const open = page.locator('button[data-ws-open]');
  if (await open.isVisible() && await open.getAttribute('aria-expanded') !== 'true') {
    await open.click();
  }
  const link = page.locator('a[data-ws=' + section + ']');
  await link.waitFor();
  assert.ok((await link.innerText()).includes(section === 'assess' ? '数据评估' : '数据市场'));
  if (section === 'assess') assert.equal(await link.getAttribute('href'), '/#assess');
  await link.click();
}

const assessment = page => page.locator('.page:not([inert]) .workspace');
const market = page => page.locator('.page:not([inert]) nav [data-id=plaza]');

async function openAssessment(page) {
  // 刷新 /#assess 时，工作台会直接恢复评估页。
  await assessment(page).or(market(page)).waitFor();
  if (!await assessment(page).isVisible()) await openWorkspace(page, 'assess');
  await assessment(page).waitFor();
  assert.equal(new URL(page.url()).hash, '#assess');
  assert.equal(await page.locator('a[data-ws=assess]').getAttribute('aria-current'), 'page');
  assert.equal(await page.locator('.page nav [data-action=tab]').count(), 0);
}

async function marketTab(page, name) {
  await assessment(page).or(market(page)).waitFor();
  if (await assessment(page).isVisible()) await openWorkspace(page, 'market');
  const id = { 数据广场: 'plaza', 需求广场: 'demands', 我的交易: 'trades' }[name];
  assert.ok(id, '未知市场页签 ' + name);
  const nav = page.locator('.page:not([inert]) nav');
  await nav.getByRole('button', { name, exact: true }).click();
  await nav.locator('.active[data-id=' + id + ']').waitFor();
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(await page.locator('a[data-ws=market]').getAttribute('aria-current'), 'page');
  assert.equal(await nav.locator('[data-id=assess]').count(), 0);
}

module.exports = { openAssessment, marketTab };
