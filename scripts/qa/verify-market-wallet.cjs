// Run with Playwright available in NODE_PATH. The existing RC2 sale still runs
// end-to-end. Only the throwaway test script receives two extra checkpoints.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const labels = { sell: '测试卖家', buy: '测试买家', other: '第二位买家' };
const progress = message => console.log('WALLET-CHECK ' + message);

async function loadAccount(p, action, role, order, amount) {
  const [response] = await Promise.all([
    p.waitForResponse(r => new URL(r.url()).pathname === '/api/wallet'), action(),
  ]);
  assert.equal(response.status(), 200);
  const wallet = await response.json();
  await p.locator('#wallet-status[data-state=ready]').waitFor();
  assert.equal(wallet.mode, 'isolated');
  assert.equal(wallet.available, String(amount));
  assert.equal(wallet.reserved, '0');
  assert.ok(wallet.did === await p.locator('#identity').inputValue());
  assert.equal(await p.locator('#identity option:checked').innerText(), labels[role]);
  assert.ok(role === 'other' ? ![order.buyer, order.seller].includes(wallet.did) :
    wallet.did === (role === 'buy' ? order.buyer : order.seller));
  assert.equal(await p.locator('#network').innerText(), '本机隔离链');
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}

async function visitWallet(p, role, order, amount) {
  const open = p.locator('button[data-ws-open]');
  if (await open.isVisible()) await open.click();
  await loadAccount(p, () => p.locator('a[data-ws=wallet]').click(), role, order, amount);
  assert.equal(new URL(p.url()).pathname, '/wallet.html');
  assert.equal(await p.locator('a[data-ws=wallet]').getAttribute('aria-current'), 'page');
}

function switchAccount(p, role, order, amount) {
  return loadAccount(p, () => p.locator('#identity').selectOption({ label: labels[role] }), role, order, amount);
}

async function records(p, role, status, title, masked = false) {
  const rows = p.locator('#records .order-row');
  const balance = masked ? '••••••' : role === 'sell' && status === '已结清' ? '0.01' : '0';
  assert.equal(await p.locator('#amount').innerText(), balance);
  assert.equal(await p.locator('#meta').innerText(), masked ? '已预留 ••••••' : '已预留 0 测试币');
  if (role === 'other') {
    assert.equal(await rows.count(), 0);
    assert.match(await p.locator('#records').innerText(), /还没有市场订单/);
    return;
  }
  assert.equal(await rows.count(), 1);
  assert.equal(await rows.locator('.tag').innerText(), role === 'sell' ? '卖出' : '买入');
  assert.equal(await rows.locator('b').innerText(), title);
  assert.equal(await rows.locator('small').innerText(), status);
  assert.equal(await rows.locator('span:last-child').innerText(), masked ? '••••••' : '标价 0.01 测试币');
}

async function filters(p, role, title) {
  for (const side of ['buy','sell','all']) {
    await p.locator('[data-side='+side+']').click();
    assert.equal(await p.locator('[data-side][aria-pressed=true]').getAttribute('data-side'), side);
    if (side === 'all' || side === role) await records(p, role, '已结清', title);
    else {
      assert.equal(await p.locator('#records .order-row').count(), 0);
      assert.match(await p.locator('#records').innerText(), side === 'buy' ? /暂无买入订单/ : /暂无卖出订单/);
    }
  }
}

async function before(page, order, title) {
  assert.equal(order.status, 'ordered');
  const p = await page();
  await visitWallet(p, 'sell', order, 0);
  await records(p, 'sell', '待付款', title);
  await switchAccount(p, 'buy', order, 0);
  await records(p, 'buy', '待付款', title);
  await p.close();
  progress('锁款前双方各有 1 笔待付款订单，可用及预留均为 0 测试币。');
}

async function after(page, buyer, order, title) {
  assert.equal(order.amount, '1000000');
  assert.equal(order.commission, '0');
  const net = BigInt(order.amount) - BigInt(order.commission);
  assert.equal(String(net), order.sellerNet);
  const total = [order.amount,order.fundingFee,order.lockFee,order.settleFee].reduce((n,v) => n + BigInt(v), 0n);
  assert.equal(total, 1100000n);
  assert.equal(order.maxTotal, '1150000');
  assert.equal(order.settlement, 'claimed');
  assert.equal(order.delivered, true);
  await visitWallet(buyer, 'buy', order, 0);
  await records(buyer, 'buy', '已结清', title);
  await filters(buyer, 'buy', title);
  progress('买家按需备款，含费支出 0.011 测试币（上限 0.0115 测试币），结清后 1 笔买入，可用及预留均为 0 测试币。');

  const seller = await page();
  await seller.setViewportSize({ width: 1440, height: 960 });
  await visitWallet(seller, 'sell', order, net);
  await records(seller, 'sell', '已结清', title);
  await filters(seller, 'sell', title);
  progress('卖家 1 笔卖出已结清，佣金为 0，净收 0.01 测试币。钱包接口与页面余额 0.01 测试币一致。');
  if (process.env.QA_WALLET_SCREENSHOT) {
    assert.doesNotMatch(await seller.locator('body').innerText(), /xctesttwo:|[a-f0-9]{48,}/i);
    await seller.screenshot({path:process.env.QA_WALLET_SCREENSHOT,fullPage:true});
  }
  await seller.locator('#mask').click();
  await records(seller, 'sell', '已结清', title, true);
  await loadAccount(seller, () => seller.reload(), 'sell', order, net);
  await records(seller, 'sell', '已结清', title, true);
  await seller.locator('#mask').click();
  await records(seller, 'sell', '已结清', title);
  await switchAccount(seller, 'other', order, 0);
  await records(seller, 'other', '', title);
  await filters(seller, 'other', title);
  await switchAccount(seller, 'buy', order, 0);
  await records(seller, 'buy', '已结清', title);
  await switchAccount(seller, 'sell', order, net);
  await records(seller, 'sell', '已结清', title);
  progress('订单方向筛选、隐藏和恢复金额、刷新保留、切换三种身份均通过。第二位买家的钱包订单列表为空。');

  for (const [p,role] of [[seller,'sell'],[buyer,'buy']]) {
    await p.getByRole('link', {name:'我的交易',exact:true}).click();
    await p.locator('.page:not([inert]) nav .active[data-id=trades]').waitFor();
    assert.equal(await p.locator('.switch option:checked').textContent(), labels[role]);
    assert.equal(await p.locator('.trade').filter({hasText:title}).count(), 1);
  }
  progress('桌面与手机端从钱包进入「我的交易」均保留原身份并显示同一订单。');
}

function run() {
  const port = process.env.QA_MARKET_WALLET_PORT || '45680';
  assert.match(port, /^45[0-9]{3}$/);
  const temp = fs.mkdtempSync('/tmp/r5-market-wallet-');
  try {
    const market = path.join(root,'market/community');
    for (const name of ['src','demo','rc2','index.html','wallet.html','package.json','verify-workspace.cjs']) {
      fs.cpSync(path.join(market,name),path.join(temp,name),{recursive:true});
    }
    let original = fs.readFileSync(path.join(market,'verify-rc2.cjs'),'utf8');
    for (const [marker,check] of [
      ['await s.close();', 'before(page, intent, title)'],
      ['assert.equal(state.reviews[0].tradeId, t.id);', 'after(page, b, t, title)'],
    ]) {
      assert.equal(original.split(marker).length,2,'RC2 checkpoint changed');
      original = original.replace(marker, marker + '\n  await require(' + JSON.stringify(__filename) + ').' + check + ';');
    }
    fs.writeFileSync(path.join(temp,'verify-rc2.cjs'),original);
    const env = { ...process.env, RC2_TEST_PORT:port, TMPDIR:temp, ICE_SERVERS:'[]',
      XCHAIN_PYTHON:process.env.XCHAIN_PYTHON || path.join(root,'.runtime/python/bin/python'),
      XCHAIN_OPENSSL_LIB:process.env.XCHAIN_OPENSSL_LIB || path.join(root,'.runtime/lib/libcrypto.3.dylib') };
    delete env.EVIDENCE_SCREENSHOTS;
    delete env.DEBUG;
    const node = process.env.XCHAIN_BIN || path.join(root,'.runtime/node/src/bitcoind');
    const result = spawnSync(process.execPath, ['verify-rc2.cjs',node],{cwd:temp,env,encoding:'utf8'});
    // No raw API data, wallet identifiers or transaction references enter the evidence.
    for (const line of (result.stdout || '').split('\n')) if (line.startsWith('WALLET-CHECK ')) console.log(line);
    if (result.status !== 0 || !/^RC2 浏览器通过 /m.test(result.stdout || '')) {
      const locations = (result.stderr || '').match(/verify-(market-wallet|rc2)\.cjs:\d+:\d+/g) || [];
      const kind = (result.stderr || '').match(/TimeoutError|AssertionError|TypeError|SyntaxError|EADDRINUSE|MODULE_NOT_FOUND/)?.[0] || 'Error';
      console.error(kind, ...new Set(locations));
      process.exitCode=1;
    } else console.log('PASS 本机隔离链真实订单、付款、签收、评价及三身份市场钱包回归通过。');
  } finally {
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:3});
  }
}

module.exports = { before, after };
if (require.main === module) run();
