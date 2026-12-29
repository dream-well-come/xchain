// 使用刚收齐的真实 WebRTC 密文。只在本页模拟插件和锁款回执，不创建额外交易。
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFile } = require('node:fs/promises');

async function inBrowser({ id, record }) {
  const { request } = await import('/demo/client.js');
  const { dialog } = await import('/src/dialogs.js');
  const { purchase } = await import('/src/purchase-backup.js');
  const { buyerId, digest, readLocal, readSecret, removeLocal } = await import('/src/vault.js');
  const { withPurchase, purchaseAttachment, exportPurchase } = await import('/src/wallet-recovery.js');
  const check = ok => { if (!ok) throw Error('购买恢复包校验失败'); };
  const reject = async (fn, re = /身份|买家|订单/) => {
    try { await fn(); } catch (e) { if (re.test(e.message)) return; throw e; }
    throw Error('未拒绝错误的恢复操作');
  };
  const state = await request();
  check(state.chain.isolated && state.chain.identityStatus === 'active');
  state.chain = {...state.chain, team:true, plugin:true, isolated:false};
  const { t, context } = purchase(state,id);
  const packet = await readLocal(buyerId(context)), details = await readSecret(buyerId(context),packet);
  check(t.status === 'ordered' && t.digest === await digest(packet.cipher) && !!details.keyHash);
  const local = {packet,details}, txId = record.txid;
  const params = {termsHash:t.termsHash,payment:{secretHash:details.secretHash}};
  const attach = () => purchaseAttachment(id,t.buyer,params);
  const changed = (patch,base = state) => ({...base,trades:[{...base.trades[0],...patch}]});
  let submits = 0;
  const unexpected = () => { submits++; throw Error('意外提交'); };
  const attempt = (snapshot,original = t) => withPurchase(snapshot,original,local,false,unexpected);
  await reject(()=>attempt({...state,did:t.seller}));
  await reject(()=>attempt(changed({digest:txId})));
  await reject(()=>attempt(changed({termsHash:txId})));
  await reject(()=>attempt(changed({listingId:txId})));
  // 传输刚开始时尚无签单摘要，实际提交时必须以新快照中的签单为准。
  const start = {...t,termsHash:undefined,digest:undefined};
  const {result,notice} = await withPurchase(state,start,local,true,async()=>{
    submits++;
    await reject(()=>attempt(state));
    await reject(()=>purchaseAttachment(id,t.seller,params));
    await reject(()=>purchaseAttachment(id,t.buyer,{...params,termsHash:txId}));
    await reject(()=>purchaseAttachment(id,t.buyer,{...params,payment:{secretHash:txId}}));
    const attachment = attach();
    const expected = {context,termsHash:t.termsHash,factor:details.factor,secretHash:details.secretHash,
      keyHash:details.keyHash,iv:packet.iv,digest:t.digest,ext:details.ext,size:new Blob([packet.cipher]).size};
    check(Object.keys(expected).length === Object.keys(attachment.recovery).length &&
      Object.entries(expected).every(([key,value])=>attachment.recovery[key]===value));
    await reject(attach);
    attachment.saved(record);
    return {txId,status:'pending'};
  });
  check(result.txId === txId && /下载/.test(notice) && !attach());

  const locked = changed({status:'pending',lockTxId:txId});
  const view = document.createElement('div'), picker = window.showSaveFilePicker;
  const original = 'purchase.lock.' + txId;
  const root = await navigator.storage.getDirectory(), name = 'purchase-'+id.slice(0,12)+'.xcp';
  const handle = await root.getFileHandle(name,{create:true});
  try {
    document.body.append(view);
    const button = action => view.querySelector('[data-action='+action+']');
    view.innerHTML = dialog(state,'trade',id);
    check(!button('savePurchase') && button('saveCipher') && !button('resendCipher'));
    view.innerHTML = dialog(locked,'trade',id);
    check(button('savePurchase') && button('saveCipher'));
    const save = (action,read = ()=>locked) =>
      exportPurchase({read},locked,button(action),new AbortController().signal);
    for (const next of [{...locked,did:t.seller}, {...locked,chain:{isolated:true}},
      changed({termsHash:txId},locked),changed({digest:txId},locked),changed({lockTxId:t.digest},locked)]) {
      let reads = 0;
      await reject(()=>save('saveCipher',()=>++reads===1 ? locked : next));
      check(reads===2);
    }
    // 用浏览器私有文件系统验写入和原子放弃，不操作用户下载目录。
    window.showSaveFilePicker = async ({suggestedName})=>{check(suggestedName===name);return handle;};
    let reads = 0;
    await reject(()=>save('savePurchase',()=>++reads===3 ? {...locked,did:t.seller} : locked));
    check(reads===3 && (await handle.getFile()).size===0);
    let aborted = false;
    window.showSaveFilePicker = async ()=>({createWritable:async()=>({
      write:async()=>{throw Error('磁盘已满');},abort:async()=>{aborted=true;}
    })});
    await reject(()=>save('savePurchase'),/磁盘已满/);
    check(aborted && !attach() && submits===1);
    window.showSaveFilePicker = async ()=>handle;
    await save('savePurchase');
    const savedHash = await digest(await handle.getFile());
    await save('saveCipher');
    return savedHash;
  } finally {
    window.showSaveFilePicker = picker;
    view.remove();
    await root.removeEntry(name);
    await removeLocal(original);
  }
}

async function verifyBuyerRecovery(page,t) {
  if (!t.proofPolicy) return {skipped:'legacy'};
  assert.equal(t.proofPolicy,'hkdf-zk-v1');
  const record = {txid:'d3'.repeat(32),to:'xctest2/purchase/1',amount:0,fee:0,time:Date.now(),
    sealed:{iv:'x'.repeat(16),ciphertext:'y'.repeat(128)}};
  const downloads = ['purchase-'+t.id.slice(0,12)+'.xcp','cipher-'+t.id.slice(0,12)+'.bin']
    .map(name=>page.waitForEvent('download',file=>file.suggestedFilename()===name));
  const [packed,raw,savedHash] = await Promise.all([...downloads,page.evaluate(inBrowser,{id:t.id,record})]);
  const bytes = await readFile(await packed.path()), cipher = await readFile(await raw.path());
  const hash = data=>createHash('sha256').update(data).digest('hex');
  assert.equal(hash(bytes),savedHash);
  assert.equal(hash(cipher),t.digest);
  assert.equal(bytes.subarray(0,4).toString(),'XCP1');
  const size = bytes.readUInt32BE(4);
  assert.ok(size>0 && size<=16384);
  assert.deepEqual(JSON.parse(bytes.subarray(8,8+size)),record);
  assert.ok(bytes.subarray(8+size).equals(cipher));
  return {mockWallet:true, XCP1:true, bytes:cipher.length, changedIdentity:true, abortedWrite:true};
}

module.exports = { verifyBuyerRecovery };
