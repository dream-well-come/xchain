// Full loopback RC2 HTTP → JS board → Python gateway → new disconnected node.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const local = path => fileURLToPath(new URL('../../'+path, import.meta.url));
process.env.XCHAIN_PYTHON ||= local('.runtime/python/bin/python');
process.env.XCHAIN_OPENSSL_LIB ||= local('.runtime/lib/libcrypto.3.dylib');
process.env.ICE_SERVERS='[]';
const free = createServer().listen(0, '127.0.0.1');
await once(free, 'listening');
process.env.PORT = String(free.address().port);
await new Promise(resolve=>free.close(resolve));
const {createHost} = await import('../../market/community/rc2/server.mjs');
const {serveDemo} = await import('../../market/community/demo/server.js');
const host = await createHost({isolated:process.env.XCHAIN_BIN || local('.runtime/node/src/bitcoind')});
const server = serveDemo(host);
const endpoint = 'http://127.0.0.1:'+process.env.PORT+'/api/community';
async function request(actor, data) {
  const r = await fetch(endpoint,{method:data?'POST':'GET', redirect:'error',
    headers:{'Content-Type':'application/json',...(actor && {'X-Demo-Did':actor})},
    body:data && JSON.stringify({...data,actor}),signal:AbortSignal.timeout(60000)});
  return {code:r.status,body:await r.json()};
}
async function ok(actor,data) {
  const {code,body}=await request(actor,data);
  assert.equal(code,200,body.error);
  return body;
}

try {
  await once(server,'listening');
  const state=await ok();
  assert.equal(state.chain.isolated,true);
  assert.equal(state.listings.length+state.demands.length+state.trades.length,0);
  const [seller,buyer]=state.identities.map(i=>i.did);
  const fingerprint='sha256:'+createHash('sha256').update('test,qa\nA,1').digest('hex');
  const summary='QA 合成样本', price='1000000';
  await ok(seller,{type:'asset',fingerprint,title:'QA',level:'processed',summary});
  const listing={type:'list',fingerprint,summary,price,license:'use',delivery:'key'};
  const byUse=await request(seller,{...listing,mode:'perUse'});
  assert.equal(byUse.code,400);
  assert.match(byUse.body.error,/整包/);
  assert.equal((await ok()).chain.height,state.chain.height);
  const saved=await ok(seller,{...listing,mode:'bundle'});
  assert.equal(saved.status,'saved');
  assert.match(saved.listingId,/^[0-9a-f]{64}$/);
  const before=await ok(buyer), listingId=before.listings[0].id;
  assert.equal(listingId,saved.listingId);
  assert.equal(before.listings[0].offchain,true);
  assert.equal(before.chain.height,state.chain.height);
  const demand={type:'demand',title:'QA 需求',summary,budget:price,deliveries:['key'],expiresAt:Date.now()+86400000};
  const maxTotal='2100000000000000';
  const overflow='2100000000000001';
  const created=await request(buyer,{...demand,maxTotal:overflow});
  const after=await ok(buyer);
  console.log('RC2 perUse=400 bundle=saved. Overflow demand HTTP',created.code,'stored',after.demands.length);
  if (created.code===200) {
    assert.equal(after.demands[0].maxTotal,overflow);
    const demandId=after.demands[0].id;
    await ok(seller,{type:'offer',listingId,demandId,price});
    const order=await request(buyer,{type:'buy',listingId,demandId,price});
    assert.equal(order.code,400);
    assert.match(order.body.error,/超出含费上限或预算无效/);
    console.log('Overflow demand received offer. Order HTTP',order.code,order.body.error);
  } else {
    assert.equal(created.code,400);
    assert.match(created.body.error,/含费上限/);
    assert.equal(after.demands.length,0);
  }
  const blocked=await ok(buyer);
  assert.equal(blocked.trades.length,0);
  assert.equal(blocked.chain.height,before.chain.height);
  console.log('After overflow: zero trades, height unchanged',blocked.chain.height);
  await ok(buyer,{...demand,maxTotal});
  const d=(await ok(buyer)).demands.find(item=>item.maxTotal===maxTotal);
  const linked={listingId,demandId:d.id,price};
  await ok(seller,{type:'offer',...linked});
  const attempts=await Promise.all(Array.from({length:4},()=>request(buyer,{type:'buy',...linked})));
  assert.equal(attempts.filter(a=>a.code===200 && a.body.status==='ordered').length,1);
  assert.equal(attempts.filter(a=>a.code===400 && /已接单|已有订单/.test(a.body.error)).length,3);
  const last=await ok(buyer);
  assert.equal(last.chain.height,before.chain.height);
  assert.equal(last.trades.length,1);
  assert.equal(last.trades[0].status,'ordered');
  console.log('At exact cap: 4 concurrent buys -> one unpaid order, 3 rejected. Height unchanged.');
  assert.equal(created.code,400,'QA-01: invalid maxTotal must be rejected before saving the demand');
} finally {
  server.close();
  host.close();
}
