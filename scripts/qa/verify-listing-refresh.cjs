// 临时隔离链。卖家通过真实宿主写入，买家始终在原页面等待轮询。
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { run, click } = require('../../market/community/verify-rc2.cjs');

async function check({ page, service }) {
  const initial = await service.read();
  assert.ok(initial.chain.isolated && initial.chain.offchainListings);
  const actor = initial.did;
  const send = (type, fields) => service.execute({ ...fields, actor, type });
  const fingerprint = 'sha256:' + createHash('sha256').update('year,qty\n2026,1').digest('hex');
  const title = '同步测试年报';
  const listing = { fingerprint, title, summary:'年度统计', price:'1000000',
    mode:'bundle', delivery:'key', license:'use' };
  await send('asset', { fingerprint, title, summary:listing.summary, level:'processed', tags:['年报'] });
  const buyer = await page('测试买家');
  await buyer.locator('.page:not([inert]) nav [data-id=plaza].active').waitFor();
  const documentId = await buyer.evaluate(() => performance.timeOrigin);
  const grid = buyer.locator('main .grid .card');
  const reads = [];
  buyer.on('request', req => {
    if (new URL(req.url()).pathname === '/api/community' && req.method() === 'GET') reads.push(Date.now());
  });
  const observe = async (name, write, check) => {
    const before = reads.length, start = Date.now();
    const receipt = await write();
    await check();
    assert.ok(reads.length > before, '未观察到自动读取');
    assert.equal(await buyer.evaluate(() => performance.timeOrigin), documentId);
    console.log(name, Date.now() - start, 'ms', '社区读取次数', reads.length - before);
    return receipt;
  };
  const card = grid.filter({hasText:title});
  const saved = await observe('发布后买家可见', () => send('list', listing), () => card.waitFor());
  assert.equal(saved.status, 'saved');
  assert.equal(saved.txId, undefined);
  const revised = await observe('改价后买家可见', () => send('editListing', {
    ...listing, listingId:saved.listingId, price:'1200000', summary:'年报已修订'
  }), () => card.filter({hasText:'年报已修订'}).locator('footer strong').filter({hasText:/^0\.012 测试币$/}).waitFor());
  assert.notEqual(revised.listingId, saved.listingId);
  assert.equal(await card.count(), 1);
  await click(card, title);
  const detail = buyer.locator('dialog[open]');
  await detail.getByText('年报已修订').waitFor();
  const withdrawn = await observe('撤销后卡片和已打开的详情同步', () =>
    send('withdraw', { listingId:revised.listingId }), async () => {
      await card.waitFor({state:'hidden'});
      await detail.getByText(/原挂单记录不可用|该挂单已下架/).waitFor();
    });
  assert.equal(withdrawn.status,'withdrawn');
  await buyer.keyboard.press('Escape');
  await click(buyer,'需求广场');
  await buyer.locator('.page:not([inert]) nav [data-id=demands].active').waitFor();
  const need = '求最新季度报表';
  await observe('新需求出现', () => send('demand', {title:need, summary:'按季度汇总销售额',
    budget:'1500000', deliveries:['key'], expiresAt:Date.now()+86400000}),
    () => grid.filter({hasText:need}).waitFor());
  const end = await service.read();
  assert.equal(end.chain.height, initial.chain.height);
  assert.equal(end.trades.length, 0);
  assert.equal(end.pendingRecords.length, 0);
  return {height:end.chain.height, orders:0, manualReloads:0};
}

run(check, '45816').catch(error => { console.error(error); process.exitCode = 1; });
