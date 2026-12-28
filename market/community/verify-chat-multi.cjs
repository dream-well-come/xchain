// 三个独立浏览器配置，回环演示服务和真实 WebRTC。禁止社区写操作和对外请求。
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:net');
const { chromium } = require('playwright');

async function verify() {
  const port = createServer().listen(0,'127.0.0.1');
  await once(port,'listening');
  process.env.PORT = String(port.address().port);
  await new Promise(resolve => port.close(resolve));
  const origin = 'http://127.0.0.1:' + process.env.PORT;
  process.env.ICE_SERVERS = '[]';
  const {serveDemo} = await import('./demo/server.js');
  const server = serveDemo();
  await once(server,'listening');
  let browser;
  try {
    const executablePath = process.env.WALLET_QA_CHROME;
    browser = await chromium.launch({headless:true,...(executablePath ? {executablePath} : {channel:'chrome'})});
    const errors = [], signals = [];
    const alex = 'did:demo:alex', lin = 'did:demo:lin', zhou = 'did:demo:zhou', lab = 'did:demo:lab';
    const marker = 'CHAT-MULTI-PRIVATE-';
    const room = (p,id,state='open') => p.locator('dialog.chat[open][data-chat-room="'+id+'"][data-state="'+state+'"]');
    const input = p => p.locator('[data-chat-input]');
    const log = p => p.locator('[data-chat-log] p');
    async function switchTo(p,id) {
      await p.locator('.switch select').selectOption(id);
      await p.locator('.page:not([inert]) .account[data-id="'+id+'"]').waitFor({state:'attached'});
    }
    async function page(id) {
      const p = await browser.newPage({viewport:{width:1680,height:960},serviceWorkers:'block'});
      p.setDefaultTimeout(24000);
      p.on('pageerror',e => errors.push(e.message));
      p.on('dialog',async d => { errors.push('不应要求结束当前私聊或额外确认'); await d.dismiss(); });
      await p.route('**/*',route => {
        const req = route.request(), url = new URL(req.url());
        if ([req.url(),req.postData(),JSON.stringify(req.headers())].some(v => v?.includes(marker)))
          errors.push('私聊内容进入 HTTP 请求');
        if (url.origin !== origin || (req.method() !== 'GET' && url.pathname !== '/api/chat')) {
          errors.push('非预期请求 '+url.pathname);
          return route.abort();
        }
        if (url.pathname === '/api/chat') signals.push(req.postDataJSON().type);
        return route.continue();
      });
      await p.goto(origin);
      await p.locator('.page:not([inert]) .grid').waitFor();
      if (id !== alex) await switchTo(p,id);
      return p;
    }
    const [a,b,c] = await Promise.all([alex,lin,zhou].map(page));
    const entry = id => a.locator('[data-chat-switch="'+id+'"]');
    const unread = id => entry(id).locator('[data-chat-unread]');
    const list = () => a.locator('[data-chat-list]').click();
    async function select(id,draft='') {
      await entry(id).click();
      await room(a,id).waitFor();
      assert.equal(await a.locator('dialog.chat[open]').count(),1);
      assert.equal(await input(a).inputValue(),draft);
    }
    async function connect(from,to,actor,peer) {
      await Promise.all([
        from.waitForResponse(r => r.url() === origin+'/api/chat' && r.request().postDataJSON().type === 'invite' && r.ok()),
        from.locator('.grid [data-chat-peer="'+peer+'"]').first().click(),
      ]);
      // A 已有会话时通过正常轮询收邀请，绝不刷新 A 或重建既有连接。
      if (to === a) await list();
      else {
        await to.reload();
        await to.locator('[data-chat-inbox]').click();
      }
      await to.locator('[data-chat-accept]').click();
      await Promise.all([room(from,peer).waitFor(),room(to,actor).waitFor()]);
    }
    async function send(p,text) {
      await input(p).fill(text);
      await input(p).press('Enter');
      await log(p).filter({hasText:text}).waitFor();
    }
    const bDraft = marker+'draft-lin', cDraft = marker+'draft-zhou';
    const b1 = marker+'lin-1', b2 = marker+'lin-2', c1 = marker+'zhou-1';
    const b3 = marker+'lin-3', c2 = marker+'zhou-2', later = marker+'lin-only';
    await connect(a,b,alex,lin);
    await input(a).fill(bDraft);
    await connect(c,a,zhou,alex);
    assert.equal(await input(a).inputValue(),'');
    await input(a).fill(cDraft);
    await send(b,b1);
    await send(b,b2);
    assert.equal(await log(a).count(),0,'后台私信不能出现在当前聊天');
    await list();
    await unread(lin).filter({hasText:/^2$/}).waitFor();
    assert.equal(await unread(zhou).count(),0);
    await select(lin,bDraft);
    assert.deepEqual(await log(a).allTextContents(),[b1,b2]);
    await input(a).press('Enter');
    await Promise.all([a,b].map(p => log(p).filter({hasText:bDraft}).waitFor()));
    await send(c,c1);
    await a.locator('[data-chat-inbox]').click();
    await unread(zhou).filter({hasText:/^1$/}).waitFor();
    assert.equal(await unread(lin).count(),0);
    await select(zhou,cDraft);
    assert.deepEqual(await log(a).allTextContents(),[c1]);
    console.log('PASS 第三人来邀时保留原连接，双向切换不串聊，独立未读计数、清零和草稿');

    await a.setViewportSize({width:390,height:844});
    await a.locator('[data-chat-minimize]').click();
    await Promise.all([send(b,b3),send(c,c2)]);
    await a.locator('[data-chat-restore]').filter({hasText:'2 条新消息'}).click();
    await room(a,zhou).waitFor();
    assert.equal(await input(a).inputValue(),cDraft);
    assert.deepEqual(await log(a).allTextContents(),[c1,c2]);
    await input(a).press('Enter');
    await Promise.all([a,c].map(p => log(p).filter({hasText:cDraft}).waitFor()));
    await list();
    await unread(lin).filter({hasText:/^1$/}).waitFor();
    assert.equal(await unread(zhou).count(),0);
    assert.ok(await a.locator('dialog.chat[open]').evaluate(el => el.scrollWidth <= el.clientWidth+1));
    await select(zhou);
    await a.locator('[data-chat-exit]').click();
    await room(c,alex,'closed').waitFor();
    await select(lin);
    assert.deepEqual(await log(a).allTextContents(),[b1,b2,bDraft,b3]);
    await send(a,later);
    await log(b).filter({hasText:later}).waitFor();
    assert.deepEqual(await log(b).allTextContents(),[b1,b2,bDraft,b3,later]);
    assert.deepEqual(await log(c).allTextContents(),[c1,c2,cDraft]);
    for (const type of ['invite','offer','answer']) assert.equal(signals.filter(t => t === type).length,2);
    console.log('PASS 窄屏收起时并发接收、恢复原私聊，退出单个会话后另一会话持续收发，无重复协商');

    await a.setViewportSize({width:1680,height:960});
    await a.locator('[data-chat-minimize]').click();
    await connect(a,c,alex,zhou);
    await list();
    await a.locator('[data-chat-exit-all]').click();
    async function disconnected() {
      await Promise.all([b,c].map(p => room(p,alex,'closed').waitFor()));
      await a.locator('dialog.chat[open],[data-chat-restore]').waitFor({state:'detached'});
    }
    await disconnected();
    await connect(a,b,alex,lin);
    await input(a).fill(marker+'unsent');
    await a.locator('[data-chat-minimize]').click();
    await connect(a,c,alex,zhou);
    await a.locator('[data-chat-minimize]').click();
    await switchTo(a,lab);
    await disconnected();
    await a.locator('[data-chat-inbox]').click();
    await a.locator('[data-contacts] > *').first().waitFor();
    assert.equal(await a.locator('[data-chat-contact],[data-chat-switch],[data-chat-input]').count(),0);
    assert.ok(!(await a.locator('body').textContent()).includes(marker));
    assert.deepEqual(errors,[]);
    console.log('PASS 全部退出、重新连接、切换 DID 全断开，新身份不见旧记录，消息和草稿未进入 HTTP 请求');
  } finally {
    await browser?.close();
    server.close();
    server.closeAllConnections();
  }
}
verify().catch(error => { console.error(error); process.exitCode = 1; });
