// 隔离 Chrome 访问内存 HTTPS 夹具。复用生产入口、插件会话与快照裁剪，模拟链与插件回执。
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Server } = require('node:http');
const { Readable } = require('node:stream');
const { chromium } = require('playwright');

async function verify() {
  const { serveDemo } = await import('./demo/server.js');
  const { pluginAuth } = await import('./rc2/plugin-auth.mjs');
  const { walletBuilds } = await import('./src/wallet-release.js');
  const host = 'market.example.org', origin = 'https://'+host;
  const dataOrigin = 'https://data.example.org';
  const wallet = {...walletBuilds.team,sha256:'a'.repeat(64)};
  const site = {host,origin,modelOrigins:[],wallet,archive:Buffer.from('test'),ice:() => [],
    publicConfig:{origin,relayOnly:false,modelOrigins:[],dataOrigins:[dataOrigin],toolOrigins:[],wallet}};
  const a = 'a'.repeat(64), b = 'b'.repeat(64), other = 'c'.repeat(64);
  let active = true;
  const listing = {id:'d'.repeat(64),seller:b,active:true,title:'私聊测试挂单',summary:'无订单',tags:[],
    delivery:'key',price:'100000',mode:'bundle',license:'use',publishedAt:Date.now(),fingerprint:'sha256:'+'d'.repeat(64)};
  const plugin = pluginAuth(async ({action,data},check) => {
    check();
    return action === 'connect' ? {prompt:{id:'fixture'}} : {did:data.did};
  },8418,'team',site);
  const listen = Server.prototype.listen;
  Server.prototype.listen = function() { return this; };
  const server = serveDemo({site,plugin,extension:{status:() => ({phase:'ready'})},forRequest(h) {
    const did = plugin.requireDid(h);
    const status = id => active || id !== a ? 'active':'pending';
    return {did,read:() => ({
      did, identities:[a,b,other].map(did => ({did,status:status(did),name:'DID '+did.slice(0,6)})),
      listings:[{...listing}],trades:[],assets:[],demands:[],offers:[],reviews:[],statements:[],pendingRecords:[],
      chain:{guest:did === 'visitor',plugin:true,team:true,isolated:false,height:3000,identityStatus:status(did),
        minimum:'100000',offchainListings:true}
    })};
  }});
  Server.prototype.listen = listen;
  function dispatch(path,body,cookie='') {
    const headers = {host,cookie,'x-forwarded-proto':'https','x-real-ip':'192.0.2.1',
      ...(body ? {origin,'content-type':'application/json','content-length':String(body.length)} : {})};
    const req = Object.assign(Readable.from(body ? [body] : []),{method:body ? 'POST':'GET',url:path,
      socket:{remoteAddress:'127.0.0.1'},headers,headersDistinct:Object.fromEntries(Object.entries(headers).map(([k,v])=>[k,[v]]))});
    return new Promise(resolve => server.emit('request',req,Object.assign(new EventEmitter(),{
      status:200,headers:{},
      setHeader(k,v) { this.headers[k.toLowerCase()] = v; },
      writeHead(status) { this.status = status; return this; },
      end(body) { this.emit('close'); resolve({status:this.status,headers:this.headers,body:body || ''}); }
    })));
  }
  const executablePath = process.env.WALLET_QA_CHROME;
  const browser = await chromium.launch({headless:true,...(executablePath ? {executablePath} : {channel:'chrome'})});
  try {
    const errors = [];
    async function tab(did) {
      const page = await browser.newPage({viewport:{width:390,height:844}});
      page.setDefaultTimeout(16000);
      if (did) {
        const challenge = await dispatch('/api/plugin/connect',Buffer.from('{}'));
        const signed = await dispatch('/api/plugin/authorize',Buffer.from(JSON.stringify({id:'fixture',did})),
          challenge.headers['set-cookie'].split(';')[0]);
        const [name,value] = signed.headers['set-cookie'].split(';')[0].split('=');
        assert.equal(name,'__Host-web3ai_seed');
        await page.context().addCookies([{name,value,url:origin,secure:true,sameSite:'Strict',httpOnly:true}]);
      }
      page.on('pageerror',e => errors.push(e.message));
      await page.route('**/*',async route => {
        const req = route.request(), url = new URL(req.url());
        if (url.origin !== origin) return route.abort();
        const response = await dispatch(url.pathname,req.postDataBuffer(),(await req.allHeaders()).cookie);
        await route.fulfill(response);
      });
      await page.goto(origin);
      await page.locator('.grid').waitFor();
      return page;
    }
    const read = p => p.evaluate(() => fetch('/api/community').then(r => r.json()));
    const buyer = await tab(a), seller = await tab(b), guest = await tab();
    assert.equal(await guest.locator('[data-chat-peer],[data-chat-inbox]').count(),0);
    assert.equal((await read(guest)).chatInvites,undefined);
    await guest.route(dataOrigin+'/**',route => route.fulfill({contentType:'text/csv',
      headers:{'access-control-allow-origin':origin},body:'day,value\n1,42\n'}));
    await guest.locator('nav [data-id=assess]').click();
    const form = guest.locator('.workspace');
    await form.locator('[name=kind]').selectOption('cloud');
    await form.locator('[name=url]').fill('https://other.example.org/private.csv');
    await form.locator('[data-local=fetch]').click();
    await form.getByText(/本站未开放该来源/).waitFor();
    await form.locator('[name=url]').fill(dataOrigin+'/sample.csv');
    await form.locator('[data-local=fetch]').click();
    await form.locator('.file-info').getByText(/sha256/).waitFor();
    await form.getByRole('button',{name:'开始评估'}).click();
    await guest.getByText(/CSV · 1 条/).first().waitFor();
    console.log('PASS HTTPS 访客可评估允许的文件来源，未开放的来源被拒绝');
    assert.deepEqual((await read(seller)).identities.map(i=>i.did),[b]);
    const started = buyer.waitForResponse(r => r.url().endsWith('/api/chat') && r.ok());
    await buyer.locator('[data-chat-peer="'+b+'"]').click();
    await started;
    const state = await read(seller);
    assert.deepEqual(state.identities.map(i=>i.did),[b]);
    assert.deepEqual(state.chatInvites.map(i=>i.peer),[a]);
    await seller.reload();
    await seller.locator('[data-chat-inbox]').click();
    assert.ok((await seller.locator('[data-invites]').innerText()).includes(a));
    await seller.locator('[data-chat-accept]').click();
    for (const p of [buyer,seller]) {
      await p.locator('dialog[data-chat-room][data-state=open]').waitFor();
      assert.ok(await p.locator('dialog[data-chat-room]').evaluate(el => el.scrollWidth <= el.clientWidth+1));
    }
    await buyer.locator('[data-chat-input]').fill('合成内容');
    await buyer.locator('[data-chat-send]').click();
    await seller.locator('[data-chat-log]').getByText('合成内容').waitFor();
    console.log('PASS HTTPS 代理入口、插件授权会话、访客隔离、无公开记录的私聊方与完整 DID 展示');
    active = false;
    await buyer.evaluate(() => window.dispatchEvent(new Event('focus')));
    await buyer.locator('dialog[data-chat-room]').waitFor({state:'detached'});
    await seller.locator('dialog[data-state=closed]').waitFor();
    await buyer.locator('[data-chat-inbox]').waitFor({state:'detached'});
    assert.equal((await read(buyer)).chatInvites,undefined);
    const denied = await buyer.evaluate(async ([actor,peer]) => {
      const response = await fetch('/api/chat',{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({actor,peer,type:'invite',tab:crypto.randomUUID()})});
      return response.status;
    },[a,b]);
    assert.equal(denied,403);
    active = true;
    await buyer.evaluate(() => window.dispatchEvent(new Event('focus')));
    await buyer.locator('[data-chat-inbox]').waitFor();
    await buyer.locator('[data-chat-peer="'+b+'"]').waitFor();
    assert.deepEqual(errors,[]);
    console.log('PASS 活跃 DID 转为待核时双方及时断开，服务端拒绝再次发起，恢复后重现入口');
  } finally {
    plugin.close();
    await browser.close();
  }
}
verify().catch(e => { console.error(e); process.exitCode = 1; });
