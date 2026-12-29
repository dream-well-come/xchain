// 仅在全新隔离测试链运行。每个 page() 使用互不共享的 Chromium 存储。
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { run, raw, click, dialog, publish, openCheckout, download, interruptFirstBlock } = require('./verify-rc2.cjs');
const { verifyResend } = require('./resend-browser.cjs');
const { verifyBuyerRecovery } = require('./buyer-recovery-browser.cjs');
const password = randomUUID();

async function exportFile(page) {
  await click(page, '交易详情');
  await click(dialog(page), '备份本单');
  for (const field of await dialog(page).locator('[type=password]').all()) await field.fill(password);
  const event = page.waitForEvent('download');
  await click(dialog(page), '加密并下载');
  const file = await readFile(await (await event).path());
  assert.equal(file.slice(0,4).toString(), 'WBK1');
  assert.ok(!file.includes('RC2-PRIVATE-ROW') && !file.includes(password) && !file.includes('secretHash'));
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  return file;
}

async function importFile(page, file, pass, expected) {
  await click(page, '交易详情');
  await click(dialog(page), '恢复交易备份');
  await dialog(page).locator('[type=file]').setInputFiles({ name:'purchase.wbk', buffer:file, mimeType:'application/octet-stream' });
  await dialog(page).locator('[type=password]').fill(pass);
  await click(dialog(page), '核验并恢复');
  await dialog(page).getByText(expected).waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
}

async function verifyPartial() {
  const {purchase, backupPurchase, recoverPurchase} = await import('/src/purchase-backup.js');
  const {buyerId,receiverId,receiptId,readSecret,readLocal,removeLocal,partials,seal,unseal,digest,addLocal,
    saveLocalFile,checkedFile} = await import('/src/vault.js');
  const {ephemeral,transferKeys,wrapKey} = await import('/src/transfer.js');
  const file = new File(['fixture'], 'receipt.txt');
  const trade = {id:'partial',listingId:'fixture',buyer:'b',seller:'s',delivery:'key',network:'xctest2',mode:'bundle',
    status:'ordered',license:'use',fingerprint:'sha256:'+await digest(file),amount:'100000',
    lockFee:'50000',settleFee:'50000',sellerNet:'100000',commission:'0'};
  const state = {chain:{isolated:true},did:'b',trades:[trade]};
  const order = purchase(state,trade.id), password = crypto.randomUUID();
  const {context} = order, id = buyerId(context), key = receiverId(context);
  const keys = () => transferKeys({context,role:'buyer',rc2:true});
  const check = ok => {if (!ok) throw Error('断点或收件密钥校验失败');};
  const reject = async (fn,re) => {
    try { await fn(); } catch (e) { if (re.test(e.message)) return; throw e; }
    throw Error('不应完成的恢复操作');
  };
  const peer = await ephemeral(), a = await keys();
  const wrapped = await seal(await wrapKey(peer.privateKey,a.publicKey,context),context,new Uint8Array([77]));
  const piece = new Uint8Array(524288), hash = 'f'.repeat(64);
  for (let i=0;i<10;i++) {
    piece[0] = i;
    await partials.put(id,i,{hash,offset:i*piece.length,data:new Blob([piece])});
  }
  await reject(() => backupPurchase(order,'short'), /备份密码/);
  const {file:archive,complete} = await backupPurchase(order,password);
  check(!complete);
  await partials.clear(id);
  await removeLocal(key);
  const migrate = (data=archive,other=order) => recoverPurchase(other,data,password);
  await reject(() => migrate(archive, purchase({...state,chain:{team:true}},trade.id)),/网络不匹配/);
  await reject(() => migrate(archive,purchase({...state,trades:[{...trade,listingId:'different'}]},trade.id)),/网络不匹配/);
  await reject(() => migrate(new Blob([archive.slice(0,200000),new Uint8Array(4096),archive.slice(204096)])),/备份已损坏/);
  await reject(() => recoverPurchase(order,archive,password,undefined,undefined,()=>{throw Error('身份失效');}), /身份失效/);
  check(!await readLocal(key) && !(await partials.list(id)).length && !await readLocal(receiptId(context)));
  // 空的自动配对记录允许恢复未签单的真断点。手动接收、云盘和签单绑定均须保留。
  const manual = await keys();
  await reject(() => migrate(), /绑定另一把/);
  check((await readLocal(key)).publicKey === manual.publicKey);
  await removeLocal(key);
  const pairing = await transferKeys({context,role:'buyer',rc2:true},true);
  for (const changes of [{termsHash:'9'.repeat(64)}, {cloudStatus:'requested'}, {fundingPending:true}]) {
    const updated = purchase({...state,trades:[{...trade,...changes}]},trade.id);
    await reject(() => migrate(archive,updated), /绑定另一把/);
    check((await readLocal(key)).publicKey === pairing.publicKey);
  }
  const pending = await Promise.allSettled([migrate(),migrate()]);
  check(pending.filter(r=>r.status==='fulfilled').length===1);
  const b = await keys();
  check(b.draw===a.draw && b.publicKey===a.publicKey && !b.privateKey.extractable && !b.device.extractable);
  const result = await unseal(await wrapKey(b.privateKey,peer.publicKey,context),context,wrapped);
  check(new Uint8Array(result)[0]===77);
  const restored = await partials.list(id);
  check(restored.length===10);
  for (const [i,part] of restored.entries()) check(part.hash===hash && part.offset===i*piece.length &&
    new Uint8Array(await part.data.arrayBuffer())[0]===i);
  const receipt = await readSecret(receiptId(context),await readLocal(receiptId(context)));
  check(receipt.orderId===trade.id && receipt.status==='ordered');
  await removeLocal(key);
  await addLocal(key,{...await ephemeral(),draw:1});
  await reject(()=>backupPurchase(order,password),/旧版断点/);
  await partials.clear(id);
  await saveLocalFile(file,trade.fingerprint,trade.buyer,id);
  const old = await backupPurchase(order,password);
  await removeLocal(key);
  await removeLocal(id);
  await migrate(old.file);
  const packet = await readLocal(id);
  check((await (await checkedFile(packet,await readSecret(id,packet),trade.fingerprint)).text())==='fixture');
  return {partial:10*piece.length, concurrency:true, crossChain:true, legacy:true, ecdh:true};
}

async function verify({ page, service }) {
  const operations = [];
  const inspect = p => p.on('request', req => {
    if (req.method() === 'POST' && req.url().endsWith('/api/transfer')) operations.push(req.postDataJSON().action);
    assert.ok(!req.postData()?.includes(password));
  });
  // 在买家已落盘、卖家还没收到第一块回执时中断真实 WebRTC 通道。
  const seller = await page(), old = await page('测试买家',true);
  const url = seller.url();
  inspect(old);
  await publish(seller);
  await click(old, '刷新记录');
  await old.evaluate(interruptFirstBlock);
  await click(old, '发起交易');
  await click(dialog(old), '创建订单');
  // 启用证明时，首块还需等待卖家证明任务完成（生产任务的超时为 360 秒）。
  const timeout = process.env.WEB3AI_DELIVERY_PROOF === '1' ? 375000 : 120000;
  await old.waitForFunction(() => window.interruptedAt === 524288, undefined, {timeout});
  await seller.goto('about:blank');
  assert.deepEqual(await old.evaluate(() => window.offsets), [0]);
  const partial = await exportFile(old);
  assert.ok(partial.length > 524288 && partial.length < raw.length);
  await old.close();
  const first = await page('测试买家',true);
  inspect(first);
  await click(first,'我的交易');
  await importFile(first,partial,password,/已恢复接收进度/);
  await first.evaluate(interruptFirstBlock);
  await seller.goto(url);
  await first.locator('[data-auto-transfer][data-stage=ready]').waitFor({timeout:90000});
  assert.deepEqual(await first.evaluate(() => window.offsets), [524288]);
  const [t] = (await service.read()).trades;
  const resend = await verifyResend(seller, first, t);
  await seller.goto('about:blank');
  const recovery = await verifyBuyerRecovery(first,t);
  const pending = await exportFile(first);
  assert.ok(pending.length > raw.length);
  assert.ok(!pending.includes(t.id));
  await first.close();
  const second = await page('测试买家',true);
  inspect(second);
  await click(second, '我的交易');
  await importFile(second, pending, password + '!', /密码、订单或网络不匹配/);
  const broken = Buffer.from(pending);
  broken[broken.length - 1] ^= 1;
  await importFile(second, broken, password, /备份已损坏/);
  await importFile(second, pending.slice(0,-1), password, /不完整/);
  await importFile(second, pending, password, /已恢复本单密文/);
  await importFile(second, pending, password, /未覆盖/);
  assert.ok(!operations.some(a => ['lock','accept','open','extensionFund'].includes(a)));
  assert.equal((await service.read()).trades[0].status, 'ordered');
  await openCheckout(second);
  await click(dialog(second), '确认锁款');
  await dialog(second).getByText(/领取交易已确认/).waitFor({timeout:90000});
  await click(dialog(second), '返回交易');
  await download(second);
  const paid = await exportFile(second);
  assert.notDeepEqual(paid,pending);
  await second.close();

  const third = await page('测试买家');
  inspect(third);
  await click(third, '我的交易');
  await importFile(third, paid, password, /已恢复本单密文/);
  await click(third,'交易详情');
  await click(dialog(third),'核验本机副本');
  await dialog(third).getByText(/文件指纹核验通过/).waitFor();
  await third.keyboard.press('Escape');
  await click(third,'下载数据');
  const dl = third.waitForEvent('download');
  await dialog(third).getByText('保存到本机').click();
  assert.deepEqual(await readFile(await (await dl).path()),raw);
  assert.equal(operations.filter(a => a === 'open').length, 1);
  assert.equal(operations.filter(a => a === 'accept').length, 1);
  assert.equal(operations.filter(a => a === 'lock').length, 1);
  const boundary = await third.evaluate(verifyPartial);
  return {...boundary, resend, recovery, profiles:4, resumedWebRTC:524288, boundKeyProtection:true, beforeAndAfterSettlement:true, wrongPassword:true, corrupted:true, truncated:true, conflict:true, bytes:raw.length};
}
run(verify).catch(e => { console.error(e); process.exitCode = 1; });
