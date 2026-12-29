import test from 'node:test';
import assert from 'node:assert/strict';
import { Server } from 'node:http';
import { Readable } from 'node:stream';
import { serveDemo } from '../demo/server.js';
import { cloudSale, cloudPurchase } from '../src/cloud.js';
import { buyerId, cacheFile, readLocal, readSecret, sellerPacketId } from '../src/vault.js';
import { ephemeral, transferKeys } from '../src/transfer.js';
import { commitments, encryptOrder, orderContext } from '../src/rc2-package.js';

const listing = {seller:'a'.repeat(64), mode:'bundle', license:'use', delivery:'key',
  fingerprint:'dataset-v1:'+'d'.repeat(64)};
const trade = {...listing, buyer:'b'.repeat(64), id:'c'.repeat(32), listingId:'e'.repeat(64),
  amount:'1000000', commission:'0', sellerNet:'1000000', lockFee:'50000', settleFee:'50000'};
const url = 'https://files.example.org/download#'.padEnd(2048,'x');
const policy = 'hkdf-zk-v1';

// Exercise the actual file store helpers with an in-memory IndexedDB substitute.
function storage(t) {
  const files = new Map();
  const set = (v,k) => files.set(k,v);
  const db = { transaction() {
    const tx = { objectStore: () => ({get:k=>({result:files.get(k)}),add:set,put:set,delete:()=>({})}) };
    queueMicrotask(() => tx.oncomplete());
    return tx;
  }};
  globalThis.IDBKeyRange = { bound:(first,last) => ({first,last}) };
  globalThis.indexedDB = { open() {
    const req = {result:db};
    queueMicrotask(() => req.onsuccess());
    return req;
  }};
  t.after(()=>{ delete globalThis.indexedDB; delete globalThis.IDBKeyRange; });
}

// Only the proof bytes are synthetic here. This test covers transport, not proof validity.
async function packet(proofPolicy) {
  const context = orderContext({...trade,proofPolicy},listing);
  const order = {context,listing,trade:{...trade,proofPolicy},role:'buyer',rc2:true};
  const {publicKey:receiver, draw} = await transferKeys(order);
  const signal = new AbortController().signal;
  const file = new File(['cloud-data'], 'test.zip');
  const sale = await encryptOrder({context,listing},file,receiver,draw);
  if (proofPolicy) Object.assign(sale.details,{keyHash:'23'.repeat(32), zk:'ab'.repeat(16224)});
  await cacheFile(sellerPacketId(context),sale.packet,sale.details);
  const custodyKey = (await ephemeral()).publicKey;
  let sealed;
  const outgoing = await cloudSale({...order,role:'seller'}, async (action,fields) => {
    if (action === 'cloudReceiver') return {receiver,draw};
    if (action === 'custodyKey') return {custodyKey};
    assert.equal(action,'seal');
    sealed = fields;
  },signal);
  await assert.rejects(outgoing.publish(url+'x'));
  await outgoing.publish(url);
  const fields = await commitments(context,sale.packet,sale.details);
  assert.equal(sealed.packageHash,fields.packageHash);
  for (const value of [url,sale.details.factor,sale.details.secret,sale.details.zk].filter(Boolean))
    assert.ok(!JSON.stringify(sealed).includes(value));
  const incoming = await cloudPurchase(order, async (action,data) => {
    if (action === 'cloudRequest') {
      assert.deepEqual(data,{receiver,draw});
      return {cloud:sealed.cloud};
    }
    assert.equal(action,'verify');
    assert.deepEqual(data,fields);
  },signal);
  assert.equal(incoming.url,url);
  await assert.rejects(incoming.receive(file),/长度/);
  await assert.rejects(incoming.receive(new Blob([new Uint8Array(incoming.size)])),/校验/);
  assert.deepEqual(await incoming.receive(outgoing.file),{fields});
  const id = buyerId(context);
  const details = await readSecret(id,await readLocal(id));
  assert.equal(details.zk,sale.details.zk);
  assert.equal(details.keyHash,sale.details.keyHash);
  if (proofPolicy) {
    assert.notEqual(fields.packageHash,(await commitments(context,sale.packet,{...details,zk:'cd'.repeat(16224)})).packageHash);
    await assert.rejects(commitments(context,sale.packet,{...details,zk:details.zk.slice(2)}),/证明/);
  }
  return {actor:trade.seller, tradeId:trade.id, action:'seal', ...sealed};
}

test('新旧云盘订单分别绑定原上下文，最长链接和完整密封包可在本机往返', async t => {
  storage(t);
  const legacy = orderContext(trade, listing);
  assert.deepEqual(JSON.parse(orderContext({...trade,proofPolicy:policy},listing)),[...JSON.parse(legacy),policy]);
  const old = await packet();
  const current = await packet(policy);
  assert.ok(old.cloud.cipher.length <= 8192);
  assert.ok(current.cloud.cipher.length > 65536 && current.cloud.cipher.length <= 76000);
  const approval = {id:'a'.repeat(32),result:{publicKey:'01'.repeat(1313),signature:'02'.repeat(2420)}};
  const approved = {...current,_approval:approval};
  t.diagnostic(JSON.stringify({legacyCipher:old.cloud.cipher.length,proofCipher:current.cloud.cipher.length,
    request:JSON.stringify(current).length,approved:JSON.stringify(approved).length}));
  assert.ok(JSON.stringify(approved).length < 256*1024);

  // Run the HTTP body and approval checks without listening on a real port.
  t.mock.method(Server.prototype,'listen',function(){return this;});
  const did = trade.seller;
  const server = serveDemo({
    plugin:{mode:'team',guard(){},requireDid:()=>did,checkQueued(){}},
    forRequest:()=>({did,read:()=>({did})}),
    transfer:(_,data)=>({size:data.cloud.cipher.length}),
  });
  const [handle] = server.listeners('request');
  async function post(data,expected) {
    const body = Buffer.from(JSON.stringify(data));
    const req = Object.assign(Readable.from([body.subarray(0,65535),body.subarray(65535)]),
      {method:'POST',url:'/api/transfer',headers:{host:'127.0.0.1:'+(process.env.PORT || 4173),'content-type':'application/json'}});
    let code=200, result;
    await handle(req,{setHeader(){},writeHead(n){code=n;return this;},end(raw){result=JSON.parse(raw);}});
    assert.equal(code,expected);
    if (code===200) assert.equal(result.size,data.cloud.cipher.length);
  }
  for (const data of [old,current,approved]) await post(data,200);
  const max = {...approved,cloud:{...current.cloud,cipher:'aa'.repeat(38000)}};
  await post(max,200);
  await post({...max,cloud:{...max.cloud,cipher:max.cloud.cipher+'aa'}},400);
  await post({...max,action:'verify'},400);
  await post({...max,extra:'x'.repeat(2048)},400);
});
