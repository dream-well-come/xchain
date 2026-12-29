import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { createChat } from '../demo/chat.js';
import { pluginAuth } from '../rc2/plugin-auth.mjs';
import { automaticOrder } from '../src/transfer.js';

const did='a'.repeat(64), peer='b'.repeat(64), third='c'.repeat(64);
async function post(service,path,data,cookie='') {
  const req=Readable.from([Buffer.from(JSON.stringify(data))]);
  req.method='POST';
  req.headers={host:'127.0.0.1:4179',origin:'http://127.0.0.1:4179','content-type':'application/json',cookie};
  const res={setHeader(k,v){if (k==='Set-Cookie') this.cookie=v.split(';')[0]}, writeHead(){return this}, end(){}};
  await service.guard(req,res,'/api/plugin/'+path);
  return res;
}

test('换钥登录成功时仅撤销原身份的旧会话、已排队写入和私聊邀请', async () => {
  const service=pluginAuth(async ({action,data})=>{
    if (action==='connect') return {prompt:{id:data.snapshot.did}};
    if (data.result.deny) throw Error('拒签');
    return {did:data.id};
  },4179);
  const chat=createChat();
  service.onRevoke(chat.revoke);
  async function login(id,address,deny=false) {
    const first=await post(service,'connect',{snapshot:{did:id,address}});
    return post(service,'authorize',{id,result:{deny},snapshot:{address:'untrusted'}},first.cookie);
  }
  const a=await login(did,'old'), b=await login(did,'old'), c=await login(third,'other');
  const invite=async actor=>chat.exchange(actor,{type:'invite',tab:randomUUID(),actor,peer},'cookie',
    ()=>({did:actor,identities:[actor,peer].map(did=>({did,status:'active'}))}));
  await invite(did);
  await invite(third);
  await assert.rejects(login(did,'new',true),/拒签/);
  assert.equal(service.requireDid(a),did);
  assert.equal(chat.invites(peer).length,2);
  const fresh=await login(did,'new');
  for (const old of [a,b]) {
    assert.equal(service.requireDid(old),'visitor');
    assert.throws(()=>service.checkQueued(old,did),{code:401});
  }
  assert.equal(service.requireDid(fresh),did);
  assert.equal(service.requireDid(c),third);
  assert.deepEqual(chat.invites(peer).map(i=>i.peer),[third]);
  service.revoke(did);
  assert.equal(service.requireDid(fresh),'visitor');
});

test('换钥待核的历史单不再自动发送文件',()=>{
  const l={id:'L',delivery:'key',seller:peer,price:'100000',fingerprint:'sha256:'+'f'.repeat(64)};
  const t={...l, lockFee:'50000',settleFee:'50000',commission:'0',sellerNet:l.price,id:'T',network:'xctest2',status:'ordered',listingId:l.id,buyer:did,seller:peer,amount:l.price};
  const state={did,chain:{identityStatus:'active'},listings:[l],trades:[t]};
  assert.ok(automaticOrder(state,t));
  t.accountNotice='请核对原付款授权';
  assert.equal(automaticOrder(state,t),undefined);
});
