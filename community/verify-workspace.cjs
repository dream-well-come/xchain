const assert = require('node:assert/strict');

async function marketTab(page, name) {
  const id = { 数据广场:'plaza', 需求广场:'demands', 我的交易:'trades', 数据评估:'assess' }[name];
  assert.ok(id, '未知社区页签 ' + name);
  const nav = page.locator('.page:not([inert]) nav');
  const tab = nav.locator('[data-id=' + id + ']');
  await tab.waitFor();
  if (!await tab.evaluate(el => el.classList.contains('active'))) await tab.click();
  await nav.locator('.active[data-id=' + id + ']').waitFor();
}

async function openAssessment(page) {
  const workspace = page.locator('.page:not([inert]) .workspace');
  if (!await workspace.isVisible()) await marketTab(page, '数据评估');
  await workspace.waitFor();
  assert.equal(new URL(page.url()).hash, '#assess');
}

module.exports = { openAssessment, marketTab };
