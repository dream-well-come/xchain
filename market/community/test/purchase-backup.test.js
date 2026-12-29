import test from 'node:test';
import assert from 'node:assert/strict';
import { dialog } from '../src/dialogs.js';
import { purchase, recoverPurchase } from '../src/purchase-backup.js';
import { receiverId, protectedReceiver, readSecret, seal, unseal } from '../src/vault.js';
import { ephemeral, wrapKey } from '../src/transfer.js';

const t = { id:'order', network:'xctest2', listingId:'data', buyer:'buyer', seller:'seller',
  amount:'1000000', lockFee:'50000', settleFee:'50000', commission:'100000', sellerNet:'900000',
  fingerprint:'sha256:'+'2'.repeat(64), license:'use', mode:'bundle', delivery:'key', status:'ordered' };
const s = { did:t.buyer, chain:{team:true,height:120}, trades:[t], listings:[], canTransfer:true, demands:[], identities:[] };
const order = purchase(s,t.id);

test('交易备份只允许原订单买家，绑定网络、订单和分析结果，状态变化不影响恢复', () => {
  const view = (state,type='trade') => dialog(state,type,t.id);
  assert.match(view(s), /备份本单.*恢复交易备份/);
  assert.match(view(s,'backupExport'), /type="password"/);
  assert.match(view(s,'backupImport'), /type="file"/);
  for (const state of [{...s,did:t.seller},{...s,did:'third'},{...s,chain:{guest:true}}]) {
    assert.throws(() => purchase(state,t.id));
    assert.doesNotMatch(view(state), /备份本单/);
    assert.doesNotMatch(view(state,'backupImport'), /type="file"/);
  }
  for (const change of [{network:'demo'}, {seller:'buyer'}, {sellerNet:'0'}, {delivery:'result'}])
    assert.throws(() => purchase({...s,trades:[{...t,...change}]},t.id));
  const scope = patch => purchase({...s,trades:[{...t,...patch}]},t.id).scope;
  assert.equal(scope({status:'confirmed', delivered:true}),order.scope);
  assert.notEqual(scope({listingId:'other'}),order.scope);
  assert.notEqual(scope({delivery:'result',resultFingerprint:'sha256:'+'9'.repeat(64)}),order.scope);
  assert.notEqual(purchase({...s,chain:{isolated:true}},t.id).scope, order.scope);
});

test('接收密钥不可导出，迁移后能打开原设备公钥包裹的材料，错误公钥和订单被拒绝', async () => {
  const a = await protectedReceiver(order.context), peer = await ephemeral();
  assert.equal(a.privateKey.extractable, false);
  assert.equal(a.device.extractable, false);
  assert.ok(!JSON.stringify(a).includes('"jwk"'));
  const plain = new TextEncoder().encode('local fixture');
  const packet = await seal(await wrapKey(peer.privateKey,a.publicKey,order.context), order.context, plain);
  const backup = await readSecret(receiverId(order.context), a);
  const b = await protectedReceiver(order.context,backup);
  assert.equal(b.publicKey, a.publicKey);
  assert.equal(b.draw,a.draw);
  assert.equal(b.privateKey.extractable,false);
  assert.deepEqual(new Uint8Array(await unseal(await wrapKey(b.privateKey,peer.publicKey,order.context),order.context,packet)),plain);
  await assert.rejects(readSecret(receiverId('other'),a));
  await assert.rejects(protectedReceiver(order.context,{...backup, publicKey:peer.publicKey}));
  for (const draw of [-1, 2**32, null, '8']) await assert.rejects(protectedReceiver(order.context,{...backup,draw}));
});

test('未知格式、非法目录、空文件和过大文件在读取正文前拒绝', async () => {
  const bad = new Uint8Array(80);
  bad.set(new TextEncoder().encode('WBK1'));
  new DataView(bad.buffer).setUint32(20, 0xffffffff);
  class Huge extends Blob { get size() { return 2**32; } }
  for (const file of [null,new Blob(),new Blob([new Uint8Array(80)]),new Blob([bad]),new Huge()]) {
    await assert.rejects(recoverPurchase(order,file,'test-password-00'), /不完整/);
  }
});
