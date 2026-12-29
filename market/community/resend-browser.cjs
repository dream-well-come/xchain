// 对两个隔离测试浏览器的实际 IndexedDB 快照逐字节比对补发密文。
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { click, dialog } = require('./verify-rc2.cjs');

async function verifyResend(seller, buyer, trade) {
  const { orderContext } = await import('./src/rc2-package.js');
  const context = orderContext(trade, trade);
  await seller.waitForFunction(async context => {
    const v = await import('/src/vault.js');
    return !(await v.hasLocal(v.sellerPacketId(context)));
  }, context, {timeout:20000});
  await seller.evaluate(async ({trade,context}) => {
    const {readLocal} = await import('/src/vault.js');
    const receipt = await readLocal('rc2-resend:' + context);
    if (receipt?.key?.extractable !== false || String(receipt.key.usages) !== 'encrypt' ||
        Object.keys(receipt).sort().join() !== 'device,key,sealed') throw Error('卖家补发记录不符合限制');
    const {request} = await import('/demo/client.js');
    const state = await request();
    if (state.did !== trade.seller || !trade.digest || state.trades.find(t=>t.id===trade.id)?.digest!==trade.digest)
      throw Error('未取到卖家原单密文摘要');
  }, {trade,context});
  await click(seller, '我的交易');
  await seller.locator('[data-action=trade][data-id="' + trade.id + '"]').click();
  const downloaded = seller.waitForEvent('download');
  await click(dialog(seller),'导出原单密文');
  const file = await downloaded;
  assert.equal(file.suggestedFilename(),'cipher-' + trade.id.slice(0,12) + '.bin');
  const data = await readFile(await file.path());
  await seller.keyboard.press('Escape');
  const equal = await buyer.evaluate(async ({context,bytes}) => {
    const {readLocal,buyerId} = await import('/src/vault.js');
    const {cipher} = await readLocal(buyerId(context));
    const raw = new Uint8Array(cipher instanceof Blob ? await cipher.arrayBuffer() : cipher);
    const binary = atob(bytes);
    return raw.length === binary.length && raw.every((n,i) => n===binary.charCodeAt(i));
  }, {context,bytes:data.toString('base64')});
  assert.ok(equal);
  return {resend:true,bytes:data.length};
}

module.exports = { verifyResend };

if (require.main === module) {
  const { run, publish, openCheckout, download } = require('./verify-rc2.cjs');
  run(async ({page,service}) => {
    const seller = await page(), buyer = await page('测试买家',true);
    await publish(seller);
    await click(buyer, '刷新记录');
    await click(buyer, '发起交易');
    await click(dialog(buyer), '创建订单');
    await openCheckout(buyer);
    const [trade] = (await service.read()).trades;
    const unpaid = await verifyResend(seller,buyer,trade);
    await click(dialog(buyer), '确认锁款');
    await dialog(buyer).getByText(/领取交易已确认/).waitFor({timeout:90000});
    await click(dialog(buyer), '返回交易');
    await download(buyer);
    await seller.reload();
    await seller.locator('.grid').waitFor();
    const [settled] = (await service.read()).trades;
    assert.equal(settled.status,'confirmed');
    assert.equal(settled.delivered,true);
    const paid = await verifyResend(seller,buyer,settled);
    assert.deepEqual(unpaid,paid);
    return {unpaid,paid};
  }).catch(e=>{console.error(e); process.exitCode=1;});
}
