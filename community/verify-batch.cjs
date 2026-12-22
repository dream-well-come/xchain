// 同一挂单、三个独立浏览器环境。检查并发、断点续传和卖家缓存的生命周期。
const assert = require('node:assert/strict');
const { run, click, dialog, input, next, raw, publish, download } = require('./verify-rc2.cjs');

async function verify({ page, service }) {
  const { orderContext } = await import('./src/rc2-package.js');
  const s = await page(null, true);
  await publish(s);
  const [listing] = (await service.read()).listings;
  const buyers = [await page('测试买家'), await page('第二位买家')];
  const events = [];
  s.on('request', req => {
    if (req.method() !== 'POST') return;
    const { action, message, tradeId } = req.postDataJSON();
    if (message?.type === 'listen' || action === 'seal') events.push([action || 'listen', tradeId]);
  });

  async function receive(b) {
    await click(b, '接收数据');
    await click(dialog(b), '开始接收');
    assert.doesNotMatch(await dialog(b).innerText(), /接收码/);
  }

  async function batch(retry = false) {
    events.length = 0;
    if (retry) await buyers[1].evaluate(() => {
      const send = RTCDataChannel.prototype.send;
      window.offsets = [];
      let cut = true;
      RTCDataChannel.prototype.send = function(data) {
        if (typeof data === 'string') {
          const msg = JSON.parse(data);
          if (msg.type === 'offset') window.offsets.push(msg.offset);
          if (cut && msg.type === 'stored') {
            cut = false;
            return this.close();
          }
        }
        return send.call(this, data);
      };
    });
    await Promise.all(buyers.map(async p => {
      await click(p, '数据广场');
      assert.equal(await p.locator('[data-action=sample]').count(), 0);
      await click(p, '发起交易');
      await click(dialog(p), '创建订单');
      return receive(p);
    }));
    if (!retry) {
      await s.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await s.locator('nav [data-id=trades] .notice-count').filter({ hasText: /^2$/ }).waitFor();
      assert.equal(await s.locator('[data-action=owner][data-id=mine] .notice-count').innerText(), '2');
      await click(s, '查看交易');
    } else await click(s, '我的交易');
    await s.locator('[data-action=batch-transfer]').click();
    const form = dialog(s).locator('form.transfer.batch');
    await form.waitFor();
    const rows = form.locator('[data-order]');
    const one = rows.filter({ hasText: '测试买家' }), two = rows.filter({ hasText: '第二位买家' });
    const send = () => form.locator('[type=submit]').click();
    assert.equal(await rows.count(), 2);
    assert.ok(await dialog(s).evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.equal(await form.locator('[name=code],[name=preview],[name=selected]:checked').count(), 0);
    await input(one, 'selected').check();
    await input(two, 'selected').check();
    await send();
    await one.locator('.transfer-status').filter({ hasText: /已发送/ }).waitFor();
    await next(buyers[0], '确认锁款');
    const ids = await Promise.all([one, two].map(row => row.getAttribute('data-order')));
    // 两个订单都开始信令协商之后才有第一笔签单。
    assert.deepEqual(events.slice(0, 2).sort(), ids.map(id => ['listen', id]).sort());
    if (retry) {
      await two.locator('.error:not(:empty)').waitFor();
      await dialog(buyers[1]).locator('.error:not(:empty)').waitFor();
      await buyers[1].keyboard.press('Escape');
      await receive(buyers[1]);
      await input(two, 'selected').check();
      await send();
    }
    await two.locator('.transfer-status').filter({ hasText: /已发送/ }).waitFor();
    await next(buyers[1], '确认锁款');
    if (retry) assert.deepEqual(await buyers[1].evaluate(() => window.offsets), [0, 524288]);
    for (const p of buyers) assert.doesNotMatch(await dialog(p).innerText(), /随机抽样|没有抽样片段/);
    assert.deepEqual(events.filter(([type]) => type === 'seal').sort(), ids.map(id => ['seal', id]).sort());
    assert.equal(events.length, retry ? 5 : 4);
    await click(form, '完成');
    await s.reload();
    await click(s, '我的交易');
    await s.locator('.trade').first().waitFor();
    assert.equal(await s.locator('.trade').filter({ hasText: /已发送/ }).count(), 2);
    assert.equal(await s.locator('[data-action=transfer],[data-action=batch-transfer]').count(), 0);
    const { trades } = await service.read();
    return ids.map(id => {
      const t = trades.find(t => t.id === id);
      assert.ok(t.status === 'ordered' && !t.delivered && !t.lockTxId && !t.txId);
      return orderContext(t, t);
    });
  }

  async function cache(contexts, markers) {
    const result = await s.evaluate(async ({ contexts, listing }) => {
      const { hasLocal, readLocal, sellerId, sellerPacketId, preparedId } = await import('/src/vault.js');
      const source = await readLocal(sellerId(listing.seller, listing.fingerprint));
      const kept = [];
      for (const ctx of contexts) {
        if (await hasLocal(sellerPacketId(ctx))) throw new Error('卖家仍保留整单密文');
        const marker = await readLocal(preparedId(ctx));
        if (marker !== undefined && marker !== true) throw new Error('回执包含多余资料');
        kept.push(marker === true);
      }
      return { size: source.cipher.byteLength, kept };
    }, { contexts, listing });
    assert.deepEqual(result, { size: raw.length + 16, kept: markers });
  }

  const contexts = await batch();
  await cache(contexts, [true, true]);
  const hashes = await Promise.all(buyers.map((p, i) => p.evaluate(async ctx => {
    const { readLocal, buyerId, digest } = await import('/src/vault.js');
    return digest((await readLocal(buyerId(ctx))).cipher);
  }, contexts[i])));
  assert.notEqual(hashes[0], hashes[1]);
  const [first, second] = buyers;
  // 模拟旧版留下的续传键，以及取消清理之后才到达的回执。
  await s.evaluate(async ctx => {
    const { addLocal, sellerPacketId } = await import('/src/vault.js');
    await addLocal(sellerPacketId(ctx), true);
  }, contexts[1]);
  await click(dialog(second), '取消订单');
  await second.locator('.trade').getByText(/订单已取消/).waitFor();
  await s.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await s.locator('.trade').getByText(/订单已取消/).waitFor();
  assert.equal(await s.locator('nav [data-id=trades] .notice-count').innerText(), '1');
  await click(s, '刷新记录');
  await s.locator('.page:not([inert]) .trade').first().waitFor();
  assert.equal(await s.locator('nav .notice-count').count(), 0);
  await s.evaluate(async ctx => (await import('/src/vault.js')).markPrepared(ctx), contexts[1]);
  await cache(contexts, [true, false]);

  await click(dialog(first), '确认锁款');
  await dialog(first).getByText(/领取交易已确认/).waitFor();
  await click(dialog(first), '返回交易');
  await click(s, '刷新记录');
  await s.locator('.trade').getByText(/货款已结清/).waitFor();
  await cache(contexts, [false, false]);
  await download(first);
  const more = await batch(true);
  await cache(more, [true, true]);
  return { bytes: raw.length, orders: contexts.length + more.length, parallel: 2, retries: 1 };
}

run(verify, '4199').catch(e => { console.error(e); process.exitCode = 1; });
