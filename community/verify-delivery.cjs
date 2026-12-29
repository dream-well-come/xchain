// 使用独立设备上下文验证两种新交付。传 --demo 可另测本地演示宿主。
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { run, click, dialog, input, next, checkTerms, openCheckout, interruptFirstBlock } = require('./verify-rc2.cjs');
const demo = process.argv[2] === '--demo';
const file = text => ({ name: 'data.csv', mimeType: 'text/csv', buffer: Buffer.from(text) });
const source = file('region,amount\nPRIVATE-SOURCE,9000');
const attachment = file('group,region\nPRIVATE-INPUT,华东\n' + '1,华东\n'.repeat(72000));
const output = file('group,total\nPRIVATE-OUTPUT,8');
// 让买家输入和卖家结果都跨过整包加密边界，仍按原测试逐字节比对。
const largeFiles = process.env.LARGE_DELIVERY === '1';
if (largeFiles) {
  for (const data of [attachment, output]) data.buffer = Buffer.concat([data.buffer, Buffer.alloc(32 * 1024 ** 2, 65)]);
}
const url = 'https://share.example.com/PRIVATE-URL/large?version=9&token=unit-test#files';
const title = { link: '大容量链接验收', result: '仅结果验收' };
const trade = (p, type) => p.locator('.trade').filter({ hasText: title[type] }).first();
const flag = async p => p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
const close = p => p.keyboard.press('Escape');

async function download(p, label, expected) {
  const pending = p.waitForEvent('download');
  await dialog(p).getByText(label, { exact: true }).click();
  assert.deepEqual(await readFile(await (await pending).path()), expected.buffer);
}

async function publish(p, type) {
  await click(p, '发布数据');
  const setup = dialog(p);
  if (type === 'link') {
    await click(setup, '开放链接');
    await setup.locator('[data-source-url]').fill(url);
  } else await setup.locator('[data-source-file]').setInputFiles(source);
  await setup.locator('[data-source-hash]').waitFor();
  if (type === 'result') await input(setup, 'delivery').selectOption(type);
  await input(setup, 'title').fill(title[type]);
  await input(setup, 'summary').fill('按约定范围交付');
  await input(setup, 'price').fill('0.01');
  assert.equal(await input(dialog(p), 'delivery').inputValue(), type);
  if (type === 'link') assert.ok(await dialog(p).locator('[data-sample]').isDisabled());
  await click(dialog(p), '确认发布');
  await p.locator('.grid').getByText(title[type]).waitFor();
}

async function order(b, type, attached = false) {
  await click(b, '数据广场');
  const card = b.locator('.grid .card').filter({ hasText: title[type] });
  await click(card, '发起交易');
  if (type === 'result') {
    await input(dialog(b), 'analysis').fill('按分组统计，输出合计');
    if (attached) await input(dialog(b), 'buyerFile').setInputFiles(attachment);
  }
  await click(dialog(b), demo ? '确认交易 · 0.01 测试币' : '创建订单');
  await trade(b, type).waitFor();
}

async function verify({ page, service }) {
  const s = await page(), b = await page(demo ? 'retail.lab' : '测试买家', true);
  if (largeFiles) for (const p of [s, b]) p.setDefaultTimeout(120000);
  const leaks = [];
  const check = /PRIVATE-(?:SOURCE|INPUT|OUTPUT|URL)|share\.example\.com/;
  for (const p of [s, b]) p.on('request', r => {
    if (check.test(r.url() + (r.postData() || ''))) leaks.push(r.method());
  });
  async function snapshot(type) {
    const state = await service.read();
    assert.doesNotMatch(JSON.stringify(state), check);
    return state.trades.find(t => t.listingId === state.listings.find(l => l.title === title[type]).id &&
      t.status !== 'failed');
  }
  async function send(type) {
    const what = type === 'link' ? '链接' : '结果';
    if (demo) await click(trade(b, type), '接收' + what);
    else await openCheckout(b, trade(b, type), largeFiles ? 240000 : 90000);
    const evidence = dialog(b).locator('[data-evidence]');
    assert.match(await evidence.innerText(), type === 'link' ? /链接地址指纹.*权限和有效期/ : /结果文件指纹.*分析是否准确/);
    assert.match(await evidence.innerText(), demo ? /锁款取得钥匙后/ : /领取结清后/);
    if (demo) {
      assert.doesNotMatch(await evidence.innerText(), /已核对密文/);
      await click(dialog(b), '开始接收');
      await click(s, '我的交易');
      await click(trade(s, type), '发送' + what);
      await click(dialog(s), '连接并发送');
      await next(s, '完成');
      await close(s);
    } else {
      await next(b, '确认锁款');
      assert.doesNotMatch(await dialog(b).innerText(), check);
      const order = await snapshot(type);
      assert.equal(order.status, 'ordered');
      assert.match(await evidence.innerText(), /已核对密文[\s\S]*领取结清后 · 待核验/);
      assert.equal(await dialog(b).locator('details code').last().textContent(),
        type === 'link' ? order.fingerprint : order.resultFingerprint);
      await click(dialog(b), '确认锁款');
      await dialog(b).getByText(/领取交易已确认/).waitFor();
      await click(dialog(b), '返回交易');
      await trade(b, type).getByText('未签收评价').waitFor();
      const t = await snapshot(type);
      assert.ok(!t.delivered && t.status === 'confirmed' && t.settlement === 'claimed');
      checkTerms(t);
      assert.equal(await trade(b, type).locator('[data-action=review]').count(), 1);
      await assert.rejects(service.execute({ type:'review', actor:t.seller, tradeId:t.id, score:5, text:'过早评价' }), /签收/);
      if (type === 'link') {
        await click(trade(b,type),'未签收评价');
        await input(dialog(b),'score').selectOption('2');
        await input(dialog(b),'text').fill('链接暂不可用');
        await click(dialog(b),'提交评价');
        await trade(b,type).getByText('评价时未签收').waitFor();
        assert.equal((await snapshot(type)).delivered,false);
      }
      await click(trade(b, type), '核验' + what);
    }
  }

  await publish(s, 'link');
  await order(b, 'link');
  assert.match((await snapshot('link')).fingerprint, /^link-v1:/);
  assert.doesNotMatch(await b.locator('body').innerText(), check);
  await send('link');
  const link = dialog(b).locator('a[target=_blank]');
  await link.waitFor();
  assert.equal(await link.getAttribute('href'), url);
  assert.ok(await dialog(b).evaluate(el => el.scrollWidth <= el.clientWidth));
  await close(b);
  assert.ok(!(await snapshot('link')).delivered);
  await b.reload();
  await click(b, '我的交易');
  await click(trade(b, 'link'), demo ? '接收链接' : '核验链接');
  await click(dialog(b), '确认链接可用并签收');
  await dialog(b).getByText('已签收', { exact:true }).waitFor();
  await close(b);
  await click(trade(b, 'link'), '查看链接');
  await link.waitFor();
  assert.equal(await link.getAttribute('href'), url);
  assert.equal(await dialog(b).locator('[data-accept]').count(), 0);
  await close(b);
  const l = await snapshot('link');
  assert.ok(l.delivered && l.status === 'confirmed');
  if (!demo) {
    await trade(b,'link').getByText('评价时未签收').waitFor();
    assert.equal(await trade(b,'link').locator('[data-action=review]').count(),0);
  }
  console.log('仅传链接、保留参数及片段、未签收评价与后续签收通过');

  await click(s, '数据广场');
  await publish(s, 'result');
  await order(b, 'result');
  await click(s, '我的交易');
  await click(trade(s, 'result'), '准备结果');
  await click(dialog(s), '拒绝订单');
  await trade(s, 'result').getByText(/失败|取消/).waitFor();
  assert.ok(!(await snapshot('result')));
  // 等买家重载后卖家再上线，确保覆盖重载后的自动读取和首次断点。
  const sellerUrl = s.url();
  if (!demo) await s.goto('about:blank');
  await order(b, 'result', true);
  await b.reload();
  await click(b, '我的交易');
  if (demo) await s.evaluate(interruptFirstBlock);
  else {
    await s.addInitScript(interruptFirstBlock);
    await s.goto(sellerUrl);
    await click(s, '我的交易');
  }
  if (demo) for (const interrupt of [true,false]) {
    await click(trade(b, 'result'), '发送输入文件');
    await next(b, '连接并发送');
    assert.equal(await dialog(b).locator('[type=file]').count(), 0);
    await click(dialog(b), '连接并发送');
    await click(s, '我的交易');
    await click(trade(s, 'result'), '接收输入文件');
    await click(dialog(s), '开始接收');
    if (interrupt) {
      for (const p of [s,b]) {
        await dialog(p).locator('.error:not(:empty)').waitFor();
        await close(p);
      }
      const pending = await snapshot('result');
      assert.ok(!pending.inputReceived && !pending.lockTxId && pending.status === 'ordered');
    }
  }
  if (demo) {
    await next(b, '完成');
    await close(b);
  } else {
    await s.waitForFunction(() => window.offsets.length === 1, null, { timeout: 90000 });
    const pending = await snapshot('result');
    assert.ok(!pending.inputReceived && !pending.lockTxId && pending.status === 'ordered');
    await trade(s, 'result').getByRole('button', { name: '准备结果' }).click({ timeout: 90000 });
  }
  await download(s, '下载输入文件', attachment);
  assert.deepEqual(await s.evaluate(() => window.offsets), [0,524288]);
  await close(s);
  const received = await snapshot('result');
  assert.ok(received.inputReceived && received.status === 'ordered' && !received.lockTxId && !received.resultFingerprint);
  if (demo) await click(trade(b, 'result'), '等待结果');
  await s.reload();
  await click(s, '我的交易');
  await click(trade(s, 'result'), '准备结果');
  await download(s, '下载输入文件', attachment);
  await dialog(s).locator('[type=file]').setInputFiles(source);
  await click(dialog(s), '确认结果文件');
  await dialog(s).getByText(/不能将挂单原件/).waitFor();
  await close(s);
  await click(trade(s, 'result'), '准备结果');
  await dialog(s).locator('[type=file]').setInputFiles(output);
  await click(dialog(s), '确认结果文件');
  await dialog(s).waitFor({state:'hidden'});
  if (demo) {
    await trade(s, 'result').getByText('发送结果', { exact:true }).waitFor();
    await flag(b);
    await dialog(b).getByText(/结果已准备/).waitFor();
    await close(b);
  }
  const ready = await snapshot('result');
  assert.equal(new Set([ready.fingerprint, ready.resultFingerprint, ready.inputFingerprint]).size, 3);
  assert.equal(ready.status, 'ordered');
  if (!demo) await b.route('**/api/transfer', route => {
    if (route.request().postDataJSON().action === 'accept') return route.abort();
    return route.continue();
  });
  await send('result');
  if (!demo) {
    await dialog(b).getByText(/签收记录尚未同步/).waitFor();
    assert.ok(!(await snapshot('result')).delivered);
    await close(b);
    await b.unroute('**/api/transfer');
    await click(trade(b, 'result'), '核验结果');
  }
  await download(b, '保存到本机', output);
  await close(b);
  await click(trade(b, 'result'), '下载结果');
  await download(b, '保存到本机', output);
  await close(b);
  await trade(b, 'result').getByText('评价对方').waitFor();
  await flag(s);
  await trade(s, 'result').getByText('评价对方').waitFor();
  const r = await snapshot('result');
  assert.ok(r.delivered && r.status === 'confirmed');
  assert.deepEqual(leaks, []);
  return { link:[l.lockHeight,l.height], result:[r.lockHeight,r.height], inputBytes:attachment.buffer.length,
    resultBytes:output.buffer.length, resumedAt:524288, privateRequests: leaks.length, approved:true };
}

run(verify, undefined, demo).catch(e => { console.error(e); process.exitCode = 1; });
