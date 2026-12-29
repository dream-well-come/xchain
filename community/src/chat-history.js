import { digest, seal, unseal } from './vault.js';

export const CHAT_HISTORY_DAYS = 7;
const day = 86400000;
const encode = new TextEncoder();
const decode = new TextDecoder('utf-8', { fatal:true });
const storageError = () => Error('无法访问本机私聊记录，请检查浏览器存储权限和空间。');
const did = value => typeof value === 'string' && /^(?:[a-f0-9]{64}|did:demo:[\w.-]{1,64})$/.test(value);
const valid = ({ id, text, outgoing }) => typeof id === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id) &&
  typeof text === 'string' && text.length <= 2000 && text.trim() !== '' && typeof outgoing === 'boolean';

async function scope(me, peer) {
  if (!did(me) || !did(peer) || me === peer) throw Error('请核对私聊双方身份。');
  return digest(JSON.stringify(['chat-v1',me,peer]));
}

// 仅索引本机时间、随机消息号和身份摘要。对方 DID、正文与方向都在认证密文内。
const context = (me, row) => JSON.stringify(['chat-v1',me,row.owner,row.thread,row.id,row.at]);
async function openMessage(me, row) {
  try {
    const bytes = await unseal(row.device, context(me,row), row);
    const { peer, text, outgoing } = JSON.parse(decode.decode(bytes));
    const message = { id:row.id, text, outgoing, at:row.at };
    if (valid(message) && Number.isSafeInteger(row.at) && row.thread === await scope(me,peer))
      return { peer, message };
  } catch { /* 一条损坏记录不阻塞其他消息。 */ }
}

let database;
async function transaction(mode, run) {
  try {
    database ??= new Promise((resolve,reject) => {
      const request = indexedDB.open('ds-chat-v1',1);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore('messages',{autoIncrement:true});
        store.createIndex('owner',['owner','thread','at']);
        store.createIndex('thread','thread');
        store.createIndex('at','at');
        store.createIndex('unique',['thread','id'],{unique:true});
      };
      request.onerror = () => reject(storageError());
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); database = undefined; };
        db.onclose = () => { database = undefined; };
        resolve(db);
      };
    }).catch(e => { database = undefined; throw e; });
    const db = await database;
    return await new Promise((resolve,reject) => {
      const tx = db.transaction('messages',mode);
      tx.onabort = () => reject(storageError());
      const request = run(tx.objectStore('messages'));
      tx.oncomplete = () => resolve(request.result);
    });
  } catch { throw storageError(); }
}

export function createChatHistory({ days = CHAT_HISTORY_DAYS } = {}) {
  if (!Number.isInteger(days) || days < 1 || !Number.isSafeInteger(days * day))
    throw Error('私聊保留天数无效。');
  const cutoff = () => Date.now() - days * day;
  async function remove(index,range) {
    await transaction('readwrite',store => {
      const query = store.index(index).getAllKeys(range());
      query.onsuccess = () => { for (const id of query.result) store.delete(id); };
      return query;
    });
  }
  const purge = () => remove('at',() => IDBKeyRange.upperBound(cutoff()));
  async function clear(me,peer) {
    const thread = await scope(me,peer);
    await remove('thread',() => thread);
  }
  async function save(me,peer,{id,text,outgoing} = {}) {
    if (!valid({id,text,outgoing})) throw Error('私聊消息无效。');
    const thread = await scope(me,peer);
    const row = { owner:await digest(me), thread, id, at:Date.now() };
    const device = await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    const packet = await seal(device,context(me,row),encode.encode(JSON.stringify({peer,text,outgoing})));
    await purge();
    // 多标签页并发时，同一会话的查重和写入必须在同一个事务里完成。
    let full = false;
    const existing = await transaction('readwrite',store => {
      const old = store.index('unique').get([thread,id]);
      const count = store.index('thread').count(thread);
      const total = store.count();
      total.onsuccess = () => {
        if (old.result) return;
        full = count.result >= 2000 || total.result >= 20000;
        if (!full) store.add({...row,device,...packet});
      };
      return old;
    });
    if (full) throw Error('本机私聊记录已达上限，请清除旧记录或等待到期。');
    if (!existing) return {id,text,outgoing,at:row.at};
    const saved = (await openMessage(me,existing))?.message;
    if (saved?.text !== text || saved.outgoing !== outgoing) throw Error('该私聊消息编号已被使用。');
    return saved;
  }
  async function records(me,thread) {
    const rows = await transaction('readonly',s => s.index('thread').getAll(thread));
    const messages = await Promise.all(rows.map(row => openMessage(me,row)));
    return messages.filter(v => v && v.message.at > cutoff()).sort((a,b) => a.message.at - b.message.at);
  }
  async function load(me,peer) {
    const thread = await scope(me,peer);
    await purge();
    return (await records(me,thread)).map(v => v.message);
  }
  async function contacts(me) {
    if (!did(me)) throw Error('请先登录。');
    const owner = await digest(me);
    await purge();
    const rows = [], recent = [];
    // 每个会话只取最新一条，避免展开所有消息和密钥。损坏时才回看该会话。
    await transaction('readonly',store => {
      const range = IDBKeyRange.bound([owner],[owner,[]]);
      const query = store.index('owner').openCursor(range,'prev');
      query.onsuccess = () => {
        const cursor = query.result;
        if (!cursor) return;
        rows.push(cursor.value);
        cursor.continue([owner,cursor.value.thread]);
      };
      return query;
    });
    for (const row of rows) {
      const record = await openMessage(me,row) ?? (await records(me,row.thread)).at(-1);
      if (record && record.message.at > cutoff()) recent.push({peer:record.peer,at:record.message.at});
    }
    return recent.sort((a,b) => b.at - a.at);
  }
  return {days,load,save,contacts,purge,clear};
}
