import test from 'node:test';
import assert from 'node:assert/strict';
import { proofFields, verifyDelivery } from '../src/delivery-proof.js';
import { serveProof, proofHashes } from '../demo/proof-assets.js';
import { commitments } from '../src/rc2-package.js';

const fp = 'sha256:'+'ab'.repeat(32);
const packet = { cipher:new ArrayBuffer(32), iv:'11'.repeat(12), digest:'ab'.repeat(32) };
const fields = { factor:'34'.repeat(32), keyHash:'cd'.repeat(32), secretHash:'aa'.repeat(32),
  zk:'de'.repeat(16224), receiver:'04'+'56'.repeat(64), ext:'txt', draw:0, sample:'' };

test('验证范围由买家本机密文、登记指纹决定，不采信对方标志', () => {
  const f = proofFields('order',packet,fp,fields);
  assert.equal(f.packet.length,32);
  assert.equal(f.fp.length,32);
  for (const size of [17,31,33,65536]) {
    const input = proofFields('order',{cipher:new ArrayBuffer(size)},fp,{...fields,full:true});
    assert.ok(!input.packet && !input.plain && !input.secret);
  }
  assert.ok(!proofFields('order',packet,'link-v1:'+fp.slice(7),fields).packet);
  assert.throws(()=>proofFields('order',{...packet,iv:''},fp,fields),/格式/);
});

test('新包缺少证明、长度不符、无效承诺和用户终止均不得报告验证通过',async () => {
  for (const zk of [undefined,1,'0','ee'.repeat(16223),'fg'.repeat(16224),'ee'.repeat(16225)]) {
    await assert.rejects(verifyDelivery('order',packet,fp,{...fields,zk}), /交付证明/);
  }
  for (const key of ['factor','keyHash','secretHash'])
    await assert.rejects(verifyDelivery('order',packet,fp,{...fields,[key]:'ab'}), /承诺/);
  await assert.rejects(verifyDelivery('order',packet,fp,fields,AbortSignal.abort()),{name:'AbortError'});
  const before = await commitments('order',packet,fields);
  for (const patch of [{keyHash:fields.factor},{zk:'11'.repeat(16224)},{draw:1}]) {
    const after = await commitments('order',packet,{...fields,...patch});
    assert.notEqual(before.packageHash,after.packageHash);
  }
});

test('证明工作线程拒绝、异常或返回非布尔值均停止付款，下一次任务可恢复',async t=>{
  const prior = Object.getOwnPropertyDescriptor(globalThis,'Worker');
  t.after(()=>prior ? Object.defineProperty(globalThis,'Worker',prior) : delete globalThis.Worker);
  let terminated = 0;
  const outcomes = [null,false,'true',true];
  globalThis.Worker = class {
    terminate(){ terminated++; }
    postMessage(input) {
      assert.ok(!input.plain && !input.secret);
      const data = outcomes.shift();
      queueMicrotask(()=>data===null ? this.onerror() : this.onmessage({data}));
    }
  };
  for(let i=0;i<3;i++) await assert.rejects(verifyDelivery('order',packet,fp,fields),/交付证明/);
  assert.equal(await verifyDelivery('order',packet,fp,fields),'full');
  assert.equal(terminated,4);
});

test('证明资源只读白名单，命中强校验标识时不重复传下载参数',async ()=>{
  async function fetchAsset(name,tag) {
    const res = {code:200,setHeader(k,v){this[k]=v;},writeHead(code){this.code=code;return this;},end(bytes){this.bytes=bytes;}};
    await serveProof(name,{headers:{'if-none-match':tag}},res,{dat:'application/octet-stream'});
    return res;
  }
  for (const name of ['../index.html','__proto__','constructor','g2.dat?x','other.dat'])
    assert.equal((await fetchAsset(name)).code,404);
  const fresh = await fetchAsset('g2.dat','"stale"');
  assert.equal(fresh.bytes.length,128);
  assert.equal(fresh.ETag,'"'+proofHashes['g2.dat']+'"');
  const cached = await fetchAsset('g2.dat',fresh.ETag);
  assert.equal(cached.code,304);
  assert.equal(cached.bytes,undefined);
});
