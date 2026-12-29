// 两个临时 Chrome 配置，独立回环端口和演示 DID。真实 WebRTC，无插件、钱包和链上写入。
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:net');
const { chromium } = require('playwright');
const { marketTab } = require('./verify-workspace.cjs');

async function verify() {
  const port = createServer().listen(0,'127.0.0.1');
  await once(port,'listening');
  process.env.PORT = String(port.address().port);
  await new Promise(resolve => port.close(resolve));
  const origin = 'http://127.0.0.1:' + process.env.PORT;
  const {serveDemo} = await import('./demo/server.js');
  const server = serveDemo();
  await once(server,'listening');
  let browser;
  try {
    const executablePath = process.env.WALLET_QA_CHROME;
    browser = await chromium.launch({headless:true,...(executablePath ? {executablePath} : {channel:'chrome'})});
    const errors = [], requests = [], signaling = [];
    const alex = 'did:demo:alex', lin = 'did:demo:lin', lab = 'did:demo:lab', zhou = 'did:demo:zhou';
    const first = '<b data-chat-marker>仅在私聊显示甲 & 🔒</b>';
    const second = '乙的私聊回复 ' + 'Q'.repeat(1800);
    const room = (p,state) => p.locator('dialog.chat[open][data-chat-room][data-state='+state+']');
    const peer = (p,did) => p.locator('[data-chat-peer="'+did+'"]').first();
    const reload = async p => { await p.reload(); await p.locator('.page:not([inert]) .grid').waitFor(); };
    async function switchTo(p,did) {
      await p.locator('.switch select').selectOption(did);
      await p.locator('.page:not([inert]) .account[data-id="'+did+'"]').waitFor({state:'attached'});
    }
    async function page(mobile = false) {
      const p = await browser.newPage(mobile ? {viewport:{width:390,height:844}} : {});
      p.setDefaultTimeout(24000);
      await p.route('**/api/community',route => {
        if (route.request().method() === 'GET') return route.continue();
        errors.push('私聊过程中意外提交了社区表单');
        return route.abort();
      });
      p.on('pageerror',e => errors.push(e.message));
      p.on('request',req => {
        const url = new URL(req.url());
        requests.push(req.url() + ' ' + (req.postData() || ''));
        if (url.origin !== origin && ['http:','https:'].includes(url.protocol)) errors.push('非本机请求 '+url.origin);
        if (url.pathname === '/api/chat') signaling.push(req.postDataJSON().type);
      });
      await p.goto(origin);
      await p.locator('.page:not([inert]) .grid').waitFor();
      return p;
    }
    async function invite(from,to,did,target,{decline = false, poll = false, history = false, button} = {}) {
      const start = signaling.length;
      const invited = from.waitForResponse(r => r.url() === origin+'/api/chat' &&
        r.request().postDataJSON().type === 'invite' && r.ok());
      const synced = poll && to.waitForResponse(async r => r.url() === origin+'/api/community' &&
        r.request().method() === 'GET' && r.ok() && (await r.json()).chatInvites?.some(i => i.peer === did));
      await (button || (history ? from.locator('[data-call]') : peer(from,target))).click();
      await invited;
      if (poll) await synced;
      else await reload(to);
      assert.ok(!signaling.slice(start).some(t => t === 'offer' || t === 'answer'));
      const outsider = [alex,lin,zhou].find(id => id !== did && id !== target);
      const unseen = await fetch(origin+'/api/community',{headers:{'X-Demo-Did':outsider}}).then(r=>r.json());
      assert.deepEqual(unseen.chatInvites,[]);
      const response = to.locator(decline ? '[data-chat-decline]' : '[data-chat-accept]').first();
      if (!await response.isVisible()) await to.locator('[data-chat-inbox]').click();
      await response.click();
      if (decline) {
        await room(from,'closed').waitFor();
        assert.ok(!signaling.slice(start).some(t => t === 'offer' || t === 'answer'));
      } else {
        await Promise.all([from,to].map(p => room(p,'open').waitFor()));
        for (const p of [from,to]) assert.equal(await room(p,'open').evaluate(el => el.matches(':modal')),false,
          '私聊浮窗不能阻断交易操作');
        assert.deepEqual(signaling.slice(start).filter(t => t === 'offer' || t === 'answer'),['offer','answer']);
      }
    }
    const buyer = await page(), seller = await page(true);
    await switchTo(seller,lin);
    assert.equal(await peer(buyer,alex).count(),0);
    assert.equal(await peer(seller,lin).count(),0);
    await invite(buyer,seller,alex,lin,{poll:true});
    await buyer.locator('[data-chat-input]').fill('    ');
    await buyer.locator('[data-chat-input]').press('Enter');
    for (const [sender,text] of [[buyer,first],[seller,second]]) {
      await sender.locator('[data-chat-input]').fill(text);
      if (sender === buyer) await sender.locator('[data-chat-input]').press('Enter');
      else await sender.locator('[data-chat-send]').click();
      for (const p of [buyer,seller]) {
        const log = room(p,'open').locator('[data-chat-log]');
        await log.filter({hasText:text}).waitFor();
        assert.equal(await log.locator('[data-chat-marker]').count(),0);
        assert.ok(await log.evaluate(el => el.scrollWidth <= el.clientWidth+1),'长文本应换行');
      }
    }
    for (const p of [buyer,seller]) assert.equal(await p.locator('[data-chat-log] p').count(),2);
    await buyer.locator('[data-chat-exit]').click();
    await room(seller,'closed').waitFor();
    assert.equal(await room(seller,'closed').locator('[data-chat-send]:enabled').count(),0);
    console.log('PASS 无订单互聊、自动收到邀请、双方交换文字、纯文本显示、移动端换行和主动退出');

    for (const p of [buyer,seller]) {
      await reload(p);
      await p.locator('[data-chat-inbox]').click();
      await p.locator('[data-chat-contact]').first().click();
      await room(p,'closed').waitFor();
      const log = p.locator('[data-chat-log]');
      await log.filter({hasText:first}).filter({hasText:second}).waitFor();
      assert.equal(await log.locator('[data-chat-marker]').count(),0);
      await reload(p);
    }
    await switchTo(buyer,lab);
    await buyer.locator('[data-chat-inbox]').click();
    await buyer.locator('[data-contacts] > *').first().waitFor();
    assert.equal(await buyer.locator('[data-chat-contact]').count(),0);
    assert.ok(!(await buyer.locator('body').textContent()).includes(first));
    await reload(buyer);
    console.log('PASS 刷新保留双方历史、同浏览器更换 DID 隔离');

    await marketTab(seller,'需求广场');
    await peer(seller,lab).waitFor();
    await marketTab(seller,'我的交易');
    await invite(seller,buyer,lin,lab,{decline:true});
    await Promise.all([buyer,seller].map(reload));
    await switchTo(buyer,alex);
    await invite(seller,buyer,lin,alex);
    await reload(buyer);
    await room(seller,'closed').waitFor();
    await seller.keyboard.press('Escape');
    await seller.locator('dialog[data-chat-room]').waitFor({state:'detached'});
    await seller.locator('[data-chat-inbox]').click();
    await seller.locator('[data-chat-contact="'+alex+'"]').click();
    await room(seller,'closed').waitFor();
    await invite(seller,buyer,lin,alex,{history:true});
    await buyer.keyboard.press('Escape');
    await buyer.locator('dialog[data-chat-room]').waitFor({state:'detached'});
    await room(seller,'closed').waitFor();
    seller.once('dialog',d => d.accept());
    await seller.locator('[data-clear]').click();
    await seller.locator('[data-chat-log] p').first().waitFor({state:'detached'});
    await reload(seller);
    await seller.locator('[data-chat-inbox]').click();
    await seller.locator('[data-contacts] > *').first().waitFor();
    assert.equal(await seller.locator('[data-chat-contact]').count(),0);
    await buyer.locator('[data-chat-inbox]').click();
    await buyer.locator('[data-chat-contact="'+lin+'"]').click();
    await buyer.locator('[data-chat-log]').filter({hasText:first}).waitFor();
    assert.ok(signaling.includes('decline') && signaling.includes('close'));
    console.log('PASS 需求入口、成交后发起、拒绝不交换 SDP、卖方主动邀请、刷新断开和信令不含正文');
    console.log('PASS 从历史重新联系、Esc 断开、单端清除不删除对方历史');

    // l2 是分析服务，确认交易时有可编辑的分析请求，可检测草稿被重建或误提交。
    await Promise.all([buyer,seller].map(reload));
    await switchTo(seller,zhou);
    await buyer.setViewportSize({width:1680,height:960});
    await invite(buyer,seller,alex,zhou);
    const before = signaling.filter(t => t === 'invite').length;
    await buyer.locator('.grid [data-action=buy][data-id=l2]').click();
    const order = buyer.locator('dialog:modal > form[data-type=buy]');
    const analysis = order.locator('[name=analysis]');
    const chatButton = order.locator('[data-chat-peer="'+zhou+'"]');
    const draft = '仅测试交易草稿保留，不实际提交';
    const restore = buyer.locator('[data-chat-restore]');
    await order.waitFor();
    await room(buyer,'open').waitFor({state:'hidden'});
    await restore.waitFor();
    await analysis.fill(draft);
    async function unread(text) {
      await seller.locator('[data-chat-input]').fill(text);
      await seller.locator('[data-chat-send]').click();
      await restore.filter({hasText:'1 条新消息'}).waitFor();
      assert.equal(await analysis.inputValue(),draft);
      assert.equal(await room(buyer,'open').isVisible(),false);
    }
    await unread('交易中第一条私信');
    await chatButton.click();
    await room(buyer,'open').locator('[data-chat-log]').filter({hasText:'交易中第一条私信'}).waitFor();
    await buyer.locator('[data-chat-input]').fill('交易中确认细节');
    await buyer.locator('[data-chat-input]').press('Enter');
    await seller.locator('[data-chat-log]').filter({hasText:'交易中确认细节'}).waitFor();
    await buyer.locator('[data-chat-minimize]').click();
    await restore.waitFor();
    await unread('交易中第二条私信');
    await restore.click();
    await room(buyer,'open').locator('[data-chat-log]').filter({hasText:'交易中第二条私信'}).waitFor();
    assert.equal(signaling.filter(t => t === 'invite').length,before,'恢复同一私聊不应重新协商');
    await buyer.keyboard.press('Escape');
    await buyer.locator('dialog[data-chat-room]').waitFor({state:'detached'});
    await room(seller,'closed').waitFor();
    assert.ok(await order.isVisible());
    assert.equal(await analysis.inputValue(),draft);
    console.log('PASS 交易确认自动收起、未读提示、交易内恢复、聊天回车不提交订单、Esc 仅断开私聊并保留草稿');

    await buyer.setViewportSize({width:390,height:844});
    await invite(buyer,seller,alex,zhou,{button:chatButton});
    assert.equal(await analysis.inputValue(),draft);
    for (const p of [buyer,seller]) assert.ok(await room(p,'open').evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.left >= -1 && rect.right <= innerWidth+1 && el.scrollWidth <= el.clientWidth+1;
    }),'移动端私聊浮窗应在视口内且不横向溢出');
    await buyer.locator('[data-chat-minimize]').click();
    await unread('交易中移动端新消息');
    await buyer.locator('[data-chat-leave]').click();
    await room(seller,'closed').waitFor();
    await restore.waitFor({state:'detached'});
    assert.equal(await analysis.inputValue(),draft);
    await order.getByRole('button',{name:'取消',exact:true}).click();
    assert.ok(requests.every(body => !/仅在私聊显示甲|乙的私聊回复|交易中|仅测试交易草稿/.test(body)));
    assert.deepEqual(errors,[]);
    console.log('PASS 移动端在订单弹窗内新建私聊、收起后直接退出、草稿保留、未提交订单或上传消息');
  } finally {
    await browser?.close();
    server.close();
    server.closeAllConnections();
  }
}
verify().catch(error => { console.error(error); process.exitCode = 1; });
