// Run with Node + Playwright + local Chrome. No user profile, chain, wallet or persistent demo store.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:net');
const path = require('node:path');
const { mkdir } = require('node:fs/promises');
const { chromium } = require('playwright');
const out = process.env.QA_LOG_DIR ? path.resolve(process.env.QA_LOG_DIR) : path.resolve(__dirname, '../../logs/r4/retest');

async function verify() {
  await mkdir(out, { recursive:true });
  // serveDemo binds and validates its origin at module import time.
  const probe = createServer().listen(0,'127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  assert.ok(![4178,4789].includes(port));
  process.env.PORT = String(port);
  process.env.ICE_SERVERS = '[]';
  const origin = 'http://127.0.0.1:' + port;
  const { serveDemo } = await import('../../market/community/demo/server.js');
  const { createDemo } = await import('../../market/community/demo/adapter.js');
  const seller = 'did:demo:seller', buyer = 'did:demo:buyer';
  const title = '门店周客流量', price = '1000000', license = 'use', delivery = 'key';
  const modes = { bundle:'整包买断', perUse:'按次付费' };
  const demo = createDemo({
    identities:[{did:seller,name:'测试卖家'},{did:buyer,name:'测试买家'}],
    assets:[{owner:seller,title,summary:'合成的门店客流数据',level:'processed',tags:['客流'],fingerprint:'sha256:' + 'a'.repeat(64)}],
    demands:[{id:'request-1',buyer,title:'采购门店客流数据',summary:'需要按周汇总的测试数据',budget:price,
      license,deliveries:[delivery],tags:['客流'],publishedAt:Date.now(),expiresAt:Date.now()+86400000}],
    offers:[],trades:[],statements:[],reviews:[],listings:[],
  });
  const server = serveDemo(demo);
  let browser;
  const errors = [];
  const read = () => demo.forUser(buyer).read();
  async function session(did) {
    const page = await browser.newPage({ viewport:{ width:1440,height:1000 }, serviceWorkers:'block' });
    page.setDefaultTimeout(8000);
    page.on('pageerror', err => errors.push(err.message));
    page.on('response', r => { if (r.status() >= 400 && r.url().includes('/api/')) errors.push(r.status()+' '+r.url()); });
    await page.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      errors.push('Unexpected non-demo request');
      return route.abort();
    });
    await page.addInitScript(id => sessionStorage.setItem('demo-did',id), did);
    await page.goto(origin);
    const modal = page.locator('dialog[open]');
    const ready = () => page.locator('.page:not([inert]) nav').waitFor();
    const field = key => modal.locator('[name=' + key + ']');
    const demands = async () => {
      await page.locator('nav [data-id=demands]').click();
      await page.locator('.page:not([inert]) nav .active[data-id=demands]').waitFor();
    };
    const respond = async () => {
      await page.locator('.grid .card [data-action=respond][data-id=request-1]').click();
      await modal.waitFor();
    };
    const submit = async type => {
      const [res] = await Promise.all([
        page.waitForResponse(r => r.url() === origin + '/api/community' && r.request().method() === 'POST' &&
          r.request().postDataJSON().type === type),
        modal.locator('footer button.primary').click(),
      ]);
      assert.equal(res.request().headers()['x-demo-did'],did);
      assert.equal(res.status(),200,await res.text());
      await modal.waitFor({ state:'hidden' });
      await ready();
    };
    const capture = name => modal.screenshot({path:path.join(out,'mode-ui-'+name+'.png'),animations:'disabled'});
    await ready();
    return { page, modal, field, demands, respond, submit, capture };
  }
  try {
    await once(server,'listening');
    browser = await chromium.launch({ channel:'chrome', headless:true });
    console.log('Google Chrome',browser.version(),'Playwright',require('playwright/package.json').version);
    const s = await session(seller);
    for (const mode in modes) {
      await s.page.locator('.bar [data-action=list]').click();
      await s.modal.locator('[data-source-file]').setInputFiles({
        name:'visits.csv', mimeType:'text/csv', buffer:Buffer.from('week,visits\n1,500\n'),
      });
      await s.modal.locator('[data-source-hash]').waitFor();
      await s.field('title').fill(title);
      await s.field('summary').fill('合成的门店客流数据');
      await s.field('mode').selectOption(mode);
      await s.field('license').selectOption(license);
      await s.field('delivery').selectOption(delivery);
      await s.field('price').fill('0.01');
      await s.submit('list');
    }
    const { listings } = await read();
    assert.equal(listings.length,2);
    const ids = Object.fromEntries(listings.map(l => [l.mode,l.id]));
    for (const l of listings) {
      assert.deepEqual([l.title,l.price,l.license,l.delivery,l.seller],[title,price,license,delivery,seller]);
      assert.equal(l.fingerprint,listings[0].fingerprint);
    }
    assert.ok(ids.bundle && ids.perUse && ids.bundle !== ids.perUse);
    console.log('PASS 通过发布表单创建两条同名、同价、同许可、同交付、同卖家、同指纹挂单');
    await s.demands();
    for (const mode in modes) {
      await s.respond();
      const select = s.field('listingId');
      await select.waitFor();
      const rows = await select.locator('option').evaluateAll(items=>items.map(x=>[x.value,x.text]));
      assert.equal(rows.length,mode==='bundle' ? 2 : 1);
      for (const [id,text] of rows) {
        const expected = listings.find(l=>l.id===id).mode;
        assert.deepEqual(Object.keys(modes).filter(key=>text.includes(modes[key])),[expected]);
        console.log('PASS 卖家选项',id,text);
      }
      await select.selectOption(ids[mode]);
      const visible = s.modal.locator('.offer-picker > [aria-hidden=true]');
      const selected = await select.locator('option:checked').textContent();
      assert.ok(selected.startsWith(modes[mode]+' · '));
      assert.ok(selected.endsWith('下载使用 · 原始数据（付款换钥匙）'));
      for (const width of [320, 390, 1440]) {
        await s.page.setViewportSize({width,height:920});
        assert.equal(await visible.innerText(), selected);
        assert.ok(await s.modal.evaluate(el => el.scrollWidth <= el.clientWidth+1));
        assert.ok(await visible.evaluate(el => el.getBoundingClientRect().bottom <= el.parentElement.getBoundingClientRect().bottom));
        if (width===320) await s.capture('mobile-'+mode);
      }
      console.log('PASS 320/390/1440 px 完整显示',modes[mode],'及交付说明');
      await s.capture('seller-'+mode);
      await s.submit('offer');
      assert.ok((await read()).offers.some(o=>o.demandId==='request-1' && o.listingId===ids[mode] && o.seller===seller));
    }
    const b = await session(buyer);
    await b.demands();
    await b.respond();
    const cards = b.modal.locator('.note').filter({has:b.page.locator('[data-action=buy]')});
    assert.equal(await cards.count(),2);
    await b.capture('buyer');
    for (const mode in modes) {
      const row = cards.filter({hasText:modes[mode]});
      assert.equal(await row.count(),1);
      const terms = await row.locator('p').innerText();
      assert.deepEqual(Object.keys(modes).filter(key=>terms.includes(modes[key])),[mode]);
      assert.equal(await row.locator('h3').innerText(),title);
      const button = row.locator('[data-action=buy]');
      assert.equal(await button.getAttribute('data-id'),ids[mode]);
      console.log('PASS 买家响应',ids[mode],terms);
      await button.click();
      await b.modal.getByText('授权与计费',{exact:true}).waitFor();
      assert.equal(await b.field('listingId').inputValue(),ids[mode]);
      assert.ok((await b.modal.innerText()).includes('下载使用 · '+modes[mode]));
      console.log('PASS 买家确认',ids[mode],modes[mode]);
      if (mode === 'bundle') {
        await b.modal.locator('.close').click();
        await b.modal.locator('#dialog-title').filter({ hasText:'查看响应' }).waitFor();
        assert.equal((await read()).trades.length,0);
      } else {
        await b.submit('buy');
      }
    }
    const {trades,offers} = await read();
    assert.equal(offers.length,2);
    assert.equal(trades.length,1);
    const [order] = trades;
    assert.deepEqual([order.demandId,order.listingId,order.mode,order.amount,order.status,order.buyer],
      ['request-1',ids.perUse,'perUse',price,'ordered',buyer]);
    assert.deepEqual(errors,[]);
    console.log('PASS 整包取消未下单，按次提交生成唯一演示订单，未锁款或交付。页面及 API 错误 0。');
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    demo.close();
    console.log('已关闭临时浏览器、演示服务和内存数据库');
  }
}
verify().catch(error => { console.error(error); process.exitCode=1; });
