// Synthetic orders only. A separate loopback origin, Chromium profile and IndexedDB.
const { chromium } = require('playwright');
const { readFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { join } = require('node:path');

async function checkDelivery(size) {
  const { orderContext, encryptOrder, openOrder, commitments } = await import('/src/rc2-package.js');
  const { verifyDelivery } = await import('/src/delivery-proof.js');
  const { digest, buyerId, readLocal, readSecret, cacheFile, removeLocal } = await import('/src/vault.js');
  const { purchase, backupPurchase, recoverPurchase } = await import('/src/purchase-backup.js');
  const { transferKeys } = await import('/src/transfer.js');
  const assert = ok => { if (!ok) throw Error('delivery proof assertion'); };
  const file = new File([crypto.getRandomValues(new Uint8Array(size))], 'receipt.txt');
  const fp = 'sha256:' + await digest(file);
  const t = { id:'0'.repeat(32), listingId:'1'.repeat(64), seller:'a'.repeat(64), buyer:'b'.repeat(64),
    network:'xctest2', amount:'100000', lockFee:'50000', settleFee:'50000', commission:'0', sellerNet:'100000',
    status:'ordered', mode:'bundle', license:'use', delivery:'key', fingerprint:fp, proofPolicy:'hkdf-zk-v1' };
  const context = orderContext(t,t), id = buyerId(context);
  const target = purchase({trades:[t], did:t.buyer, chain:{isolated:true}}, t.id);
  const order = {listing:t, trade:t, context, role:'buyer', rc2:true};
  const {publicKey,draw} = await transferKeys(order);
  const begin = performance.now();
  const sale = await encryptOrder(order,file,publicKey,draw);
  const generated = Math.round(performance.now()-begin);
  const {secret,...details} = sale.details;
  const fields = await commitments(context,sale.packet,details);
  assert(details.zk.length === 32448);
  await cacheFile(id,sale.packet,details,true);
  const password = crypto.randomUUID(), archive = await backupPurchase(target,password);
  assert(archive.complete);
  await removeLocal(id);
  await recoverPurchase(target,archive.file,password);
  const packet = await readLocal(id), saved = await readSecret(id,packet);
  assert(!saved.secret && (await commitments(context,packet,saved)).packageHash===fields.packageHash);
  const start = performance.now();
  const mode = await verifyDelivery(context,packet,fp,saved);
  const verified = Math.round(performance.now()-start);
  assert(mode === (size===16?'full':'key'));
  const received = await openOrder(order,packet,saved,secret);
  assert(await digest(received.file)===fp.slice(7));
  console.log(JSON.stringify({size,mode,generated,verified,backup:true,opened:true}));
  const altered = size === 16 ? fp.replace(/^sha256:./,fp[7]==='0'?'sha256:1':'sha256:0') : fp;
  let failed = false;
  try { await verifyDelivery(size===16?context:context+'x',packet,altered,saved); }
  catch (e) { failed = /交付证明无效/.test(e.message); }
  assert(failed);
}

async function main() {
  const server = createServer(async (req,res) => {
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'");
    if (req.url === '/') return res.writeHead(200,{'Content-Type':'text/html'}).end('<title>QA</title>');
    if (req.method !== 'GET' || !/^\/(proof|src)\/[a-z0-9.-]+\.(js|dat|wasm)$/.test(req.url)) return res.writeHead(404).end();
    const mime = req.url.endsWith('.js')?'text/javascript':req.url.endsWith('.wasm')?'application/wasm':'application/octet-stream';
    try { const data = await readFile(join(__dirname,req.url)); res.writeHead(200,{'Content-Type':mime}).end(data); }
    catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  server.unref();
  const browser = await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true});
  try {
    const page = await browser.newPage();
    page.on('console',m=>{ if (m.type()==='log') console.log(m.text()); });
    await page.goto('http://127.0.0.1:'+server.address().port+'/');
    for (const size of [16,17]) {
      await page.evaluate(checkDelivery,size);
      console.log('PASS',size,'bytes, rejected changed public input');
    }
  } finally { await browser.close(); server.close(); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
