const assert = require('node:assert/strict');
const { chromium } = require('playwright');

// 两个独立浏览器会话共用临时内存社区，所有读写均由此测试拦截。
async function verify() {
  const { createDemo } = await import('./demo/adapter.js');
  const demo = createDemo();
  const origin = 'http://127.0.0.1:' + (process.env.PORT || 4173);
  const browser = await chromium.launch({ channel: 'chrome' });
  const errors = [], refused = [];
  async function session(did) {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(id => sessionStorage.setItem('demo-did', id), did);
    await page.route('**/api/**', async route => {
      const req = route.request();
      if (req.url() === origin + '/api/presence' && req.method() === 'POST' &&
          req.headers()['x-demo-did'] === did) return route.fulfill({ json: {} });
      if (req.url() !== origin + '/api/community' || req.headers()['x-demo-did'] !== did) {
        errors.push(req.url());
        return route.abort();
      }
      const service = demo.forUser(did);
      if (req.method() === 'GET') return route.fulfill({ json: await service.read() });
      const input = req.postDataJSON();
      try {
        return route.fulfill({ json: await service.execute(input) });
      } catch (e) {
        refused.push(input.type);
        return route.fulfill({ status: 409, json: { error: e.message } });
      }
    });
    await page.goto(origin);
    const modal = page.locator('dialog[open]');
    const ready = () => page.locator('.page:not([inert]) nav').waitFor();
    const field = key => modal.locator('[name=' + key + ']');
    const card = title => page.locator('.grid .card').filter({ hasText: title });
    const action = (title, key) => card(title).locator('[data-action=' + key + ']');
    const tab = async id => {
      await page.locator('nav [data-id=' + id + ']').click();
      await page.locator('.page:not([inert]) nav .active[data-id=' + id + ']').waitFor();
    };
    const submit = async (stale = false) => {
      await modal.locator('footer button.primary').click();
      if (stale) {
        await modal.locator('.error').filter({ hasText: /.+/ }).waitFor();
        await modal.locator('.close').click();
      }
      await modal.waitFor({ state:'hidden' });
      await ready();
    };
    const cancel = () => modal.getByRole('button', { name:'取消', exact:true }).click();
    await ready();
    return { page, modal, field, card, action, tab, submit, cancel };
  }
  try {
    const s = await session('did:demo:alex');
    const read = () => demo.forUser('did:demo:alex').read();
    const original = '会员消费标签包', title = '会员月度标签', demand = '寻找月度消费标签';
    async function openListing() {
      await s.page.locator('.bar [data-action=list]').click();
      await s.modal.locator('[data-source-file]').setInputFiles({
        name:'tags.txt', mimeType:'text/plain', buffer:Buffer.from('sample tags'),
      });
      await s.modal.locator('[data-source-hash]').waitFor();
      await s.field('title').fill(original);
      await s.field('summary').fill('测试标签说明');
    }
    await openListing();
    const price = s.field('price');
    assert.equal(await price.getAttribute('inputmode'), 'decimal');
    for (const value of ['1e-8', '-1', '0.000000001', '01', '0.123456789']) {
      await price.fill(value);
      assert.equal(await price.evaluate(field => field.checkValidity()), false);
    }
    for (const value of ['0', '21000000.00000001']) {
      await price.fill(value);
      await s.modal.locator('footer button.primary').click();
      await s.modal.locator('.error').filter({ hasText: /测试币/ }).waitFor();
    }
    assert.deepEqual(refused, []);
    await price.fill('0.0000086');
    await s.submit();
    const initial = (await read()).listings.find(l => l.title === original);
    assert.equal(initial.price, '860');
    await s.page.locator('[data-action=owner][data-id=mine]').click();
    await s.action(original,'editListing').click();
    assert.equal(await s.field('price').inputValue(),'0.0000086');
    await s.field('price').fill('0.00001111');
    await s.cancel();
    await s.action(original,'editListing').click();
    assert.equal(await s.field('price').inputValue(),'0.0000086');
    await s.field('title').fill(title);
    await s.field('tags').fill('月度、会员');
    await s.field('price').fill('0.0000092');
    await s.field('license').selectOption('train');
    await s.field('summary').fill('按月度、消费频次分组');
    await s.submit();
    await s.card(title).waitFor();
    assert.equal(await s.page.locator('[data-action=owner][aria-pressed=true]').getAttribute('data-id'),'mine');
    const listing = (await read()).listings.find(l => l.id === initial.id);
    assert.equal(listing.publishedAt,initial.publishedAt);
    assert.equal(listing.fingerprint,initial.fingerprint);
    assert.deepEqual(listing.tags,['月度','会员']);
    assert.equal(listing.price,'920');
    assert.equal(listing.license,'train');

    // 买家打开旧确认页，卖家只换说明，不改价格，旧确认也必须被拒绝。
    const b = await session('did:demo:lin');
    await b.card(title).waitFor();
    assert.equal(await b.action(title,'editListing').count(),0);
    assert.equal(await b.action(title,'withdraw').count(),0);
    await b.action(title,'buy').click();
    await s.action(title,'editListing').click();
    assert.equal(await s.field('summary').inputValue(),'按月度、消费频次分组');
    await s.field('summary').fill('按月度、消费频次和地区分组');
    await s.submit();
    await b.submit(true);
    assert.deepEqual(refused,['buy']);
    assert.ok(!(await read()).trades.some(t => t.listingId === listing.id));

    await b.tab('demands');
    await b.page.locator('.bar [data-action=demand]').click();
    await b.field('title').fill(demand);
    await b.field('summary').fill('用于会员偏好分类');
    await b.field('budget').fill('0.000015');
    await b.submit();
    const posted = (await read()).demands.find(d => d.title === demand);
    await s.tab('demands');
    await s.card(demand).waitFor();
    assert.equal(await s.action(demand,'editDemand').count(),0);
    await s.action(demand,'respond').click();
    await s.field('listingId').selectOption(listing.id);
    await b.action(demand,'editDemand').click();
    assert.equal(await b.field('budget').inputValue(),'0.000015');
    assert.equal(await b.field('maxTotal').inputValue(),'');
    await b.field('title').fill('取消这次修改');
    await b.cancel();
    await b.action(demand,'editDemand').click();
    assert.equal(await b.field('title').inputValue(),demand);
    const updated = '分类训练所需月度标签';
    await b.field('title').fill(updated);
    await b.field('tags').fill('分类、训练');
    await b.field('summary').fill('训练会员偏好分类模型');
    await b.field('budget').fill('0.000012');
    await b.field('maxTotal').fill('0.000013');
    await b.field('license').selectOption('train');
    for (const mode of ['link','result']) await b.modal.locator('[name=deliveries][value=' + mode + ']').uncheck();
    await b.submit();
    await b.card(updated).waitFor();
    const saved = (await read()).demands.find(d => d.id === posted.id);
    assert.equal(saved.publishedAt,posted.publishedAt);
    assert.equal(saved.expiresAt,posted.expiresAt);
    assert.equal(saved.budget,'1200');
    assert.equal(saved.maxTotal,'1300');
    assert.deepEqual(saved.deliveries,['key']);
    assert.deepEqual(saved.tags,['分类','训练']);
    await s.submit(true);
    assert.deepEqual(refused,['buy','offer']);
    assert.ok(!(await read()).offers.some(o => o.demandId === saved.id));
    console.log('数据及需求挂单的预填、取消、保存、归属和旧表单冲突检查通过');

    // 从已修改的记录发起响应，验证两端立即锁定，买家按新价格成交。
    await s.tab('demands');
    await s.action(updated,'respond').click();
    await s.field('listingId').selectOption(listing.id);
    await s.submit();
    await s.tab('plaza');
    await s.card(title).waitFor();
    assert.equal(await s.action(title,'editListing').count(),0);
    assert.equal(await s.action(title,'withdraw').count(),0);
    await b.tab('demands');
    await b.card(updated).waitFor();
    assert.equal(await b.action(updated,'editDemand').count(),0);
    await b.action(updated,'respond').click();
    await b.modal.locator('[data-action=buy]').click();
    assert.match(await b.modal.innerText(),/按月度、消费频次和地区分组/);
    await b.submit();
    await b.page.locator('.trade').filter({ hasText:title }).waitFor();
    const order = (await read()).trades.find(t => t.listingId === listing.id);
    assert.equal(order.amount,'920');
    assert.equal(order.demandId,saved.id);
    assert.equal(order.license,'train');
    console.log('响应后双方编辑入口锁定，成交按更新后的条款及关联需求完成');

    // 另一份挂单没有响应。买家在卖家编辑时直接下单，不能追改已确认的条款。
    await openListing();
    await s.field('price').fill('0.0000094');
    await s.submit();
    await s.action(original,'editListing').click();
    await s.field('price').fill('0.0000099');
    await b.tab('plaza');
    await b.action(original,'buy').click();
    await b.submit();
    await s.submit(true);
    await s.tab('plaza');
    await s.card(original).waitFor();
    assert.equal(await s.action(original,'editListing').count(),0);
    assert.equal(await s.action(original,'withdraw').count(),0);
    assert.equal((await read()).listings.find(l => l.title === original).price,'940');
    assert.deepEqual(refused,['buy','offer','editListing']);
    console.log('编辑中被直接下单时保存被拒，保留原交易价格');

    // 买家已打开下单表单，但卖家先撤销，旧表单不能成交。
    const extra = '可撤销的月度标签';
    await openListing();
    await s.field('title').fill(extra);
    await s.field('price').fill('0.0000096');
    await s.submit();
    const withdrawn = (await read()).listings.find(l => l.title === extra);
    await b.tab('plaza');
    await b.action(extra,'buy').click();
    await s.action(extra,'withdraw').click();
    await s.submit();
    await s.card(extra).waitFor({ state:'hidden' });
    await b.submit(true);
    assert.deepEqual(refused,['buy','offer','editListing','buy']);
    assert.ok(!(await read()).trades.some(t => t.listingId === withdrawn.id));
    assert.deepEqual(errors,[]);
    console.log('挂单撤销后旧表单下单被拒，响应或交易后撤销入口已关闭');
  } finally {
    await browser.close();
    demo.close();
  }
}
verify().catch(error => { console.error(error); process.exitCode = 1; });
