import test from 'node:test';
import assert from 'node:assert/strict';
import { canResend, downloadResend, resendCipher } from '../src/resend.js';
import { createCommunity } from '../src/community.js';
import { orderContext, sellerPacket, syncSellerOrders } from '../src/rc2-package.js';
import { resultId } from '../src/delivery.js';
import { saveLocalFile, readLocal, readSecret, markPrepared, sellerPacketId, sellerId, legacy, digest, reproduceCipher } from '../src/vault.js';
import { fingerprintOf } from '../src/fingerprint.js';

const hash = 'a'.repeat(64);
const trade = { network:'xctest2', seller:'S', buyer:'B', id:'order', listingId:'listing', mode:'bundle',
  license:'use', amount:'100000', sellerNet:'100000', commission:'0', lockFee:'50000', settleFee:'50000',
  termsHash:hash, digest:hash, status:'ordered', fingerprint:'sha256:'+hash, delivery:'key' };
const state = t => ({did:t.seller,chain:{identityStatus:'active'},trades:[t]});
const settled = { status:'confirmed', settlement:'claimed', txId:'1'.repeat(64), lockTxId:'2'.repeat(64),
  height:107, index:1, lockIndex:2, lockHeight:101, blockHash:hash, lockBlockHash:hash };

test('仅本单卖家可补发有效签单密文，拒绝访客、错网、角色不符、过期及不完整的领取凭据', async () => {
  const s = state(trade);
  for (const t of [trade, {...trade,...settled}, {...trade, status:'locked'}, {...trade, cloudStatus:'sent'}])
    assert.equal(canResend(t,s),true);
  for (const change of [{did:'B'},{did:'X'}, {chain:{guest:true,identityStatus:'active'}},
    {chain:{identityStatus:'conflict'}}, {chain:null}]) {
    await assert.rejects(resendCipher({...s,...change},trade.id),/仅允许/);
  }
  for (const change of [{termsHash:''},{digest:''},{seller:'B'},{network:'demo'},{accountNotice:'换钥'},
    {delivery:'result'},{delivery:'result',resultFingerprint:trade.fingerprint},{delivery:'link'},
    {delivery:'result',resultFingerprint:'sha256:'+'b'.repeat(64),inputFingerprint:trade.fingerprint},
    {delivery:'unknown'},{status:'refunded'},{status:'detached'},{status:'failed'},
    {status:'expired'},{status:'unknown'},{...settled,height:106},{...settled,settlement:'refunded'}]) {
    assert.equal(canResend({...trade,...change},s),false);
  }
  await assert.rejects(resendCipher(s,trade.id,AbortSignal.abort()),{name:'AbortError'});
});

test('仅向交易双方返回有效密文摘要，不公开补发凭据', async () => {
  const base = { ...state({...trade,secret:'private',factor:'private'}), listings:[], assets:[],
    identities:[], reviews:[], statements:[], demands:[], offers:[] };
  const community = createCommunity({snapshot:()=>base, board:{read:()=>base}});
  for (const did of ['S','B','third']) {
    base.did = did;
    const view = await community.read(), [row] = view.trades;
    assert.equal(row.digest,did==='third' ? undefined : trade.digest);
    assert.equal(canResend(row,view),did==='S');
    assert.doesNotMatch(JSON.stringify(row),/private/);
  }
  base.trades[0].digest = 'malformed';
  base.did = 'S';
  assert.equal((await community.read()).trades[0].digest,undefined);
});

// 只模拟 IndexedDB 的请求时序。加密、校验、分块和重建使用真实的 WebCrypto。
function storage(t) {
  const files = new Map();
  const request = result => {
    const req = {result};
    queueMicrotask(() => req.onsuccess?.());
    return req;
  };
  const db = {transaction() {
    const tx = {objectStore:()=>({
      get:k=>request(files.get(k)), count:k=>request(Number(files.has(k))),
      getAllKeys:p=>request([...files.keys()].filter(k => k.startsWith(p))),
      put:(v,k)=>files.set(k,v), add:(v,k)=>{assert(!files.has(k));files.set(k,v);}, delete:k=>files.delete(k),
    })};
    queueMicrotask(()=>queueMicrotask(()=>tx.oncomplete()));
    return tx;
  }};
  globalThis.IDBKeyRange = {bound:first=>first};
  globalThis.indexedDB = {open:()=>request(db)};
  t.after(()=>{delete globalThis.indexedDB;delete globalThis.IDBKeyRange;});
  return files;
}

test('密文补发兼容文件、云盘、链接、分块及结果，复核原单摘要并清理取消和退款记录',async t=>{
  const files = storage(t);
  for (const [kind,delivery,raw] of [
    ['sha256','key','a,b,c'], ['dataset-v1','key','zip'], ['link-v1','link','https://example.org/record'],
    ['stream-v1','key','stream'], ['sha256','result','result'], ['sha256','key',new Uint8Array(legacy+1)],
  ]) {
    const file = new File([raw], 'fixture.txt');
    const fp = await fingerprintOf(file,kind);
    const result = delivery==='result';
    const sale = {...trade, id:kind+delivery+file.size, delivery, fingerprint:result ? trade.fingerprint : fp};
    if (result) sale.resultFingerprint=fp;
    if (kind==='dataset-v1') sale.cloudStatus='sent';
    const s = state(sale), context = orderContext(sale,sale);
    const source = result ? resultId(sale) : sellerId(sale.seller,fp);
    const receiptId = 'rc2-resend:'+context;
    await saveLocalFile(file,fp,sale.seller,source);
    const order = {context,listing:{...sale,fingerprint:fp},trade:sale,sourceId:source};
    const {packet} = await sellerPacket(order,'04'+'55'.repeat(64),42);
    sale.digest = packet.digest;
    const exportFile = () => resendCipher(s,sale.id);
    const output = await exportFile();
    assert.equal(output.type,'application/octet-stream');
    assert.equal(await digest(output),packet.digest);
    if (delivery==='link') {
      const button = {dataset:{id:sale.id},isConnected:true};
      const signal = new AbortController().signal;
      for (const change of [{did:'B'},{chain:{...s.chain,team:true}},{trades:[]},
        {trades:[{...sale,status:'failed'}]},{trades:[{...sale,digest:hash}]},
        {trades:[{...sale,buyer:'other'}]}]) {
        let reads = 0;
        const service = {read:()=>++reads===1 ? s : {...s,...change}};
        await assert.rejects(downloadResend(service,s,button,signal),/身份或订单已变化/);
        assert.equal(reads,2);
      }
      const cached = files.get(sellerPacketId(context));
      new Uint8Array(cached.cipher)[0] ^= 1;
      await assert.rejects(exportFile(),/本机密文与原签单不符/);
    }
    const receipt = await readLocal(receiptId);
    assert.deepEqual(receipt.key.usages,['encrypt']);
    assert.equal(receipt.key.extractable,false);
    assert.deepEqual(Object.keys(receipt).sort(),['device','key','sealed']);
    assert.deepEqual(await readSecret(receiptId,receipt),{iv:packet.iv,digest:packet.digest,fingerprint:fp});
    await assert.rejects(reproduceCipher(context,source,trade.fingerprint,sale.digest),/补发凭据/);
    if (!sale.cloudStatus) await markPrepared(context);
    Object.assign(sale,settled);
    await syncSellerOrders(s);
    assert.equal(await readLocal(sellerPacketId(context)),undefined);
    assert.deepEqual(await (await exportFile()).arrayBuffer(),await output.arrayBuffer());
    sale.digest = hash;
    await assert.rejects(exportFile(),/补发凭据/);
    sale.digest = packet.digest;
    const local = files.get(source);
    files.delete(source);
    await assert.rejects(exportFile(),/缺少本单原件/);
    files.set(source,local);
    if (kind==='link-v1') {
      const bad = structuredClone(local);
      new Uint8Array(bad.cipher)[0] ^= 1;
      files.set(source,bad);
      await assert.rejects(exportFile(),/认证失败/);
      files.set(source,local);
    }
    Object.assign(sale, result ? {status:'failed', txId:null, lockTxId:null} :
      {status:'refunded',settlement:'refunded',height:138});
    await syncSellerOrders(s);
    assert.equal(await readLocal(receiptId),undefined);
    assert.equal(await readLocal(source),local);
  }
});
