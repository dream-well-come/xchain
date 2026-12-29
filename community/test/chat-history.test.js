import assert from 'node:assert/strict';
import test from 'node:test';
import { CHAT_HISTORY_DAYS, createChatHistory } from '../src/chat-history.js';

const me = 'a'.repeat(64), peer = 'b'.repeat(64);
const sample = { id:crypto.randomUUID(), text:'测试消息', outgoing:false };

test('本地私聊记录默认滚动保留七天，天数只接受可表示的正整数', () => {
  assert.equal(CHAT_HISTORY_DAYS,7);
  assert.equal(createChatHistory().days,7);
  assert.equal(createChatHistory({days:21}).days,21);
  for (const days of [NaN,Infinity,Number.MAX_SAFE_INTEGER,0,-1,'7',7.1,null])
    assert.throws(() => createChatHistory({days}),/天数/);
});

test('访客、未登录、伪造标识或自发自收不可读取或清空记录', async () => {
  const h = createChatHistory();
  for (const bad of ['visitor','did:demo:','did:demo:bad/name',null,undefined,'',{},me.toUpperCase()]) {
    await assert.rejects(h.contacts(bad),/请先登录/);
    await assert.rejects(h.load(bad,peer),/双方身份/);
    await assert.rejects(h.clear(me,bad),/双方身份/);
    await assert.rejects(h.save(me,bad,sample),/双方身份/);
  }
  await assert.rejects(h.load(me,me),/双方身份/);
});

test('消息号、非空文本、长度和方向均须符合私聊协议', async () => {
  const h = createChatHistory();
  for (const value of [{id:'id'},{id:null},{id:sample.id+'0'},{text:0},{text:'\t \n'},
      {text:'好'.repeat(2001)},{outgoing:'false'},{outgoing:0}])
    await assert.rejects(h.save(me,peer,{...sample,...value}),/消息无效/);
});

test('本机存储不可用时明确拒绝，重新尝试仍不降级为明文保存', async t => {
  const h = createChatHistory();
  let opens = 0;
  const before = Object.getOwnPropertyDescriptor(globalThis,'indexedDB');
  Object.defineProperty(globalThis,'indexedDB',{ configurable:true, value:{
    open() { opens++; throw Error('private database details'); },
  }});
  t.after(() => before ? Object.defineProperty(globalThis,'indexedDB',before) : delete globalThis.indexedDB);
  const failure = /^无法访问本机私聊记录，请检查浏览器存储权限和空间。$/;
  await assert.rejects(h.save('did:demo:lin','did:demo:lab',{...sample,text:'好'.repeat(2000)}),{message:failure});
  await assert.rejects(h.load(me,peer),{message:failure});
  await assert.rejects(h.purge(),{message:failure});
  assert.equal(opens,3);
});
