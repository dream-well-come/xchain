// Real Web Crypto and IndexedDB in ephemeral Chrome profiles. Routes never leave this process.
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { chromium } = require('playwright');

async function verify() {
  const executablePath = process.env.WALLET_QA_CHROME;
  const browser = await chromium.launch({ headless:true, ...(executablePath ? {executablePath} : {channel:'chrome'}),
    args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const origin = 'https://history.example.org';
    const me = 'a'.repeat(64), peer = 'b'.repeat(64), other = 'c'.repeat(64);
    const zero = Date.UTC(2026,0,1), week = 7 * 86400000;
    async function tab(ctx) {
      const p = await ctx.newPage();
      await p.route('**/*',route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin || route.request().method() !== 'GET') return route.abort();
        if (url.pathname === '/') return route.fulfill({contentType:'text/html',body:'<!doctype html>'});
        if (!/^\/src\/[\w-]+\.js$/.test(url.pathname)) return route.abort();
        return route.fulfill({contentType:'text/javascript',path:join(__dirname,url.pathname)});
      });
      await p.goto(origin);
      await p.evaluate(async start => {
        const {createChatHistory} = await import('/src/chat-history.js');
        window.chat = createChatHistory();
        window.setDays = days => { window.chat = createChatHistory({days}); };
        window.clock = start;
        Date.now = () => window.clock;
        window.store = async run => {
          const req = indexedDB.open('ds-chat-v1');
          const db = await new Promise((ok,fail) => {
            req.onsuccess = () => ok(req.result);
            req.onerror = () => fail(req.error);
          });
          try {
            const tx = db.transaction('messages','readwrite');
            const result = run(tx.objectStore('messages'));
            return await new Promise((ok,fail) => {
              tx.oncomplete = () => ok(result?.result);
              tx.onabort = () => fail(tx.error);
            });
          } finally { db.close(); }
        };
      },zero);
      return p;
    }
    const profile = await browser.newContext({serviceWorkers:'block'});
    const a = await tab(profile), b = await tab(profile);
    const call = (p,method,...args) => p.evaluate(([method,...args]) => window.chat[method](...args),[method,...args]);
    const tick = n => a.evaluate(n => window.clock = n,zero+n);
    const m = {id:randomUUID(),text:'<b>本机测试</b>\n🔒',outgoing:false,at:1};
    const [first,repeated] = await Promise.all([a,b].map(p => call(p,'save',me,peer,m)));
    assert.deepEqual(first,{...m,at:zero});
    assert.deepEqual(first,repeated);
    await tick(1);
    assert.deepEqual(await call(a,'save',me,peer,m),first);
    for (const conflict of [{text:'改写'},{outgoing:true}])
      await assert.rejects(call(a,'save',me,peer,{...m,...conflict}),/编号已被使用/);
    assert.deepEqual(await call(b,'load',me,peer),[first]);
    assert.deepEqual(await call(a,'load',peer,me),[]);
    assert.deepEqual(await call(a,'contacts',peer),[]);
    assert.deepEqual(await call(await tab(await browser.newContext()),'load',me,peer),[]);
    assert.ok(await a.evaluate(async ([me,peer,text]) => {
      const [row] = await store(s=>s.getAll());
      const raw = JSON.stringify(row);
      return ![me,peer,text].some(word=>raw.includes(word)) && !('outgoing' in row) &&
        !row.device.extractable && row.device.algorithm.name === 'AES-GCM' &&
        row.cipher instanceof ArrayBuffer && !localStorage.length && !sessionStorage.length;
    },[me,peer,m.text]));
    console.log('PASS encrypted local messages, receiver clock, tab races, replay and DID/profile isolation');
    const next = await call(a,'save',me,peer,{...m,id:randomUUID(),text:'好'.repeat(2000),outgoing:true});
    await tick(2);
    await call(a,'save',me,other,m);
    await call(a,'save',peer,me,m);
    assert.deepEqual(await call(b,'contacts',me),[{peer:other,at:zero+2},{peer,at:zero+1}]);
    await tick(week-1);
    assert.deepEqual(await call(a,'load',me,peer),[first,next]);
    await tick(week);
    assert.deepEqual(await call(a,'load',me,peer),[next]);
    assert.equal(await a.evaluate(()=>store(s=>s.count())),3);
    await call(a,'clear',me,peer);
    assert.deepEqual(await call(a,'contacts',me),[{peer:other,at:zero+2}]);
    assert.equal((await call(a,'load',peer,me)).length,1);
    await a.evaluate(()=>setDays(2));
    await call(a,'purge');
    assert.equal(await a.evaluate(()=>store(s=>s.count())),0);
    console.log('PASS exact seven-day threshold, shorter retention, contact ordering and scoped deletion');

    const good = await call(a,'save',me,peer,m);
    for (const damage of ['at','cipher','owner']) {
      const id = randomUUID();
      await call(a,'save',me,peer,{...m,id});
      await a.evaluate(async ([id,damage]) => {
        await store(s => {
          const cursor = s.openCursor();
          cursor.onsuccess = () => {
            const c = cursor.result;
            if (c.value.id !== id) return c.continue();
            const row = c.value;
            if (damage === 'at') row.at--;
            if (damage === 'cipher') new Uint8Array(row.cipher)[0] ^= 1;
            if (damage === 'owner') row.owner = '0'.repeat(64);
            c.update(row);
          };
        });
      },[id,damage]);
    }
    assert.deepEqual(await call(a,'load',me,peer),[good]);
    assert.deepEqual(await call(a,'contacts',me),[{peer,at:good.at}]);
    console.log('PASS tampered timestamps, ciphertext and ownership cannot modify loaded messages');

    await a.evaluate(async () => {
      const rows = await store(s => s.getAll());
      const {thread,at,owner} = rows[0];
      await store(s => {
        for (let i=rows.length;i<2000;i++) s.add({thread,at,owner,id:crypto.randomUUID()});
      });
    });
    const extra = {...m,id:randomUUID()};
    await assert.rejects(call(a,'save',me,peer,extra),/达上限/);
    assert.deepEqual(await call(a,'save',me,peer,m),good);
    await call(a,'clear',me,peer);
    assert.equal((await call(a,'save',me,peer,extra)).id,extra.id);
    console.log('PASS conversation limit, idempotent retries at capacity, and recovery after clear');
  } finally { await browser.close(); }
}
verify().catch(e => { console.error(e); process.exitCode = 1; });
