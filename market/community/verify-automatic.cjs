// 独立买卖双方，真实隔离节点。下单后双方都停留在广场，不做任何传输操作。
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { run, click, dialog, publish, raw, openCheckout, checkTerms, download } = require('./verify-rc2.cjs');

async function verify({ page, service }) {
  const { orderContext } = await import('./src/rc2-package.js');
  const s = await page();
  await publish(s);
  const url = s.url();
  await s.goto('about:blank');
  const b = await page('测试买家', true);
  const height = (await service.read()).chain.height;
  const operations = [];
  for (const p of [s, b]) p.on('request', req => {
    if (req.method() !== 'POST' || !req.url().endsWith('/api/transfer')) return;
    const data = req.postDataJSON();
    operations.push(data.action === 'seal' && ('secret' in data || !/^04[0-9a-f]{248}$/.test(data.envelope))
      ? 'invalid' : data.action);
  });
  await click(b, '发起交易');
  await click(dialog(b), '创建订单');
  await b.locator('.trade').waitFor();
  const [order] = (await service.read()).trades;
  assert.equal(order.status, 'ordered');
  const ctx = orderContext(order, order);
  const fp = 'sha256:' + createHash('sha256').update(raw).digest('hex');
  assert.equal(order.fingerprint, fp);
  // 同一浏览器切换 DID，新的身份不能接管原订单。
  for (const label of ['第二位买家', '测试买家']) {
    await b.locator('.switch select').selectOption({ label });
    await b.locator('.account').getByText(label).waitFor({ state: 'attached' });
    const card = b.locator('.trade').filter({ hasText: order.id });
    await card.waitFor({ state: label === '测试买家' ? 'visible' : 'detached' });
  }
  await b.reload();
  await b.locator('.grid').waitFor();
  assert.equal(await b.evaluate(async ctx => {
    const v = await import('/src/vault.js');
    return v.hasLocal(v.buyerId(ctx));
  }, ctx), 0);
  assert.deepEqual(operations, []);

  await s.goto(url);
  await s.locator('.grid').waitFor();
  await s.evaluate(async ctx => {
    const v = await import('/src/vault.js');
    const end = Date.now() + 90000;
    while (!await v.hasLocal(v.preparedId(ctx))) {
      if (Date.now() > end) throw Error('卖家未收到买家保存回执');
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }, ctx);
  for (const p of [s, b]) {
    assert.ok(await p.locator('.grid').isVisible());
    assert.equal(await dialog(p).count(), 0);
  }
  const received = await b.evaluate(async ctx => {
    const v = await import('/src/vault.js');
    const id = v.buyerId(ctx), packet = await v.readLocal(id);
    const details = await v.readSecret(id, packet);
    return { integrity: await v.digest(packet.cipher) === packet.digest, size: v.byteSize(packet.cipher),
      locked: !!details.factor && !!details.secretHash && !details.secret && !details.key,
      partials: (await v.partials.list(id)).length };
  }, ctx);
  assert.deepEqual(received, { integrity: true, size: raw.length + 16, locked: true, partials: 0 });
  assert.deepEqual(operations, ['custodyKey', 'seal', 'verify']);
  await s.goto('about:blank');
  await b.reload();
  await click(b, '我的交易');
  await openCheckout(b);
  assert.equal(await dialog(b).locator('details code').last().textContent(), fp);
  assert.equal(operations.filter(action => action === 'seal').length, 1);
  assert.ok(operations.every(action => ['custodyKey', 'seal', 'verify'].includes(action)));
  const pending = await service.read(), [t] = pending.trades;
  assert.equal(pending.chain.height, height);
  assert.ok(t.id === order.id && t.status === 'ordered' && !t.lockTxId && !t.termsTxId && !t.txId && !t.delivered);
  await click(dialog(b), '确认锁款');
  await dialog(b).getByText(/领取交易已确认/).waitFor();
  await click(dialog(b), '返回交易');
  await download(b);
  const [done] = (await service.read()).trades;
  checkTerms(done);
  assert.ok(done.id === order.id && done.delivered && done.status === 'confirmed' && done.settlement === 'claimed');
  assert.equal(done.height, done.lockHeight + 6);
  assert.equal(done.fingerprint, fp);
  // 卖家换到空白浏览器，不能跨设备读取源文件、提交不符的文件或阻塞买家取消。
  await click(b, '数据广场');
  await click(b, '发起交易');
  await click(dialog(b), '创建订单');
  const waiting = b.locator('.trade').filter({ has: b.locator('[data-auto-transfer][data-stage=waiting]') });
  await waiting.waitFor();
  const seller = await page();
  await click(seller, '我的交易');
  const missing = seller.locator('.trade').filter({ has: seller.locator('[data-auto-transfer][data-stage=missing]') });
  await missing.locator('[data-action=transfer]').click();
  await dialog(seller).locator('[type=file]').setInputFiles({ name: 'sales.csv', mimeType: 'text/csv', buffer: Buffer.from('other') });
  await dialog(seller).locator('[type=submit]').click();
  await dialog(seller).getByText(/指纹不符/).waitFor();
  await seller.keyboard.press('Escape');
  await waiting.locator('[data-action=transfer]').click();
  await click(dialog(b), '取消订单');
  await b.locator('.trade').getByText(/订单已取消/).waitFor();
  await seller.reload();
  await click(seller, '我的交易');
  await seller.locator('.trade').getByText(/订单已取消/).waitFor();
  assert.equal(await seller.locator('[data-auto-transfer]').count(), 0);
  const end = await service.read();
  const cancelled = end.trades.find(item => item.id !== done.id);
  assert.ok(cancelled.status === 'failed' && !cancelled.termsHash && !cancelled.lockTxId);
  assert.equal(end.chain.height, done.height);
  await seller.close();

  // 无效签单回执必须停下，不能在刷新后循环向卖方钱包请求签名。
  let seals = 0;
  await s.context().route('**/api/transfer', route => {
    if (route.request().postDataJSON().action === 'seal' && ++seals === 1) {
      return route.fulfill({ json: { status: 'ordered', verified: false } });
    }
    return route.continue();
  });
  await click(b, '数据广场');
  await click(b, '发起交易');
  await click(dialog(b), '创建订单');
  await waiting.waitFor();
  await s.goto(url);
  await click(s, '我的交易');
  const paused = s.locator('.trade [data-auto-transfer][data-stage=paused]');
  await paused.filter({ hasText: /凭证未通过核验/ }).waitFor({ timeout: 60000 });
  await s.reload();
  await click(s, '我的交易');
  await paused.waitFor();
  assert.equal(seals, 1);
  assert.equal(await b.locator('[data-stage=ready]').count(), 0);
  // 原交易双方在私聊中协商恢复。另一个同身份卖家标签页恢复，不应重复签单或打断聊天。
  const invited = b.waitForResponse(r => r.url().endsWith('/api/chat') && r.request().postDataJSON().type === 'invite');
  await b.locator('.trade [data-chat-peer]').first().click();
  assert.ok((await invited).ok());
  await s.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await s.locator('[data-chat-inbox]').click();
  await s.locator('[data-chat-accept]').click();
  for (const p of [s,b]) await p.locator('dialog[data-chat-room][data-state=open]').waitFor();
  const popup = s.waitForEvent('popup');
  await s.evaluate(() => { window.open(location.href); });
  const twin = await popup;
  await click(twin,'我的交易');
  await twin.locator('.trade [data-action=auto-resume]').click();
  await b.locator('[data-auto-transfer][data-stage=ready]').waitFor({timeout:90000});
  const text = 'RC2-PRIVATE-ROW 确认已经收到本单密文';
  await b.locator('[data-chat-input]').fill(text);
  await b.locator('[data-chat-send]').click();
  await s.locator('[data-chat-log]').getByText(text).waitFor();
  await b.locator('[data-chat-minimize]').click();
  await b.locator('.trade:has([data-stage=ready]) [data-action=transfer]').click();
  const checkout = b.locator('dialog:modal > form.transfer');
  await checkout.locator('[data-pay]').waitFor();
  await checkout.locator('[data-chat-peer]').click();
  await b.locator('[data-chat-log]').getByText(text).waitFor();
  await s.locator('[data-chat-input]').fill('RC2-PRIVATE-ROW 核对后自行决定是否付款');
  await s.locator('[data-chat-send]').click();
  await b.locator('[data-chat-log]').getByText(/核对后自行决定是否付款/).waitFor();
  if (process.env.PEER_SCREENSHOT) await b.screenshot({path:process.env.PEER_SCREENSHOT});
  await b.locator('[data-chat-exit]').click();
  await s.locator('dialog[data-chat-room][data-state=closed]').waitFor();
  await twin.close();
  assert.ok(await checkout.locator('[data-pay]').isVisible());
  assert.equal(seals, 2);
  await click(dialog(b), '取消订单');
  await b.locator('.trade').filter({ hasText: /订单已取消/ }).nth(1).waitFor();
  assert.equal((await service.read()).chain.height, done.height);
  return { sellerInitiallyOffline: true, identitySwitched: true, backgroundReceipt: true, automaticPayment: false,
    sellerOfflineAtPayment: true, missingSourceCancelled: true, invalidReceiptPaused: true, bytes: raw.length, fingerprint: fp,
    chatDuringTransfer:true, chatDuringCheckout:true, concurrentTabs:true, lock: done.lockHeight, claim: done.height };
}

if (!process.argv[2]) throw new Error('请传入隔离测试节点 bitcoind 路径');
run(verify).catch(e => { console.error(e); process.exitCode = 1; });
