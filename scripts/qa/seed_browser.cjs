// Node 22.13.1+, Playwright, Chrome and the --seed https://market.example.org wallet build.
// Serve real community files and APIs on loopback. Only the upstream chain and tool data are fixtures.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { renderWebUiHtml } = require('../../mindpack/src/web/ui.ts');

const root = join(__dirname,'../..');
const market = 'https://market.example.org', tool = 'https://data.example.org', local = 'http://127.0.0.1:4789';
const html = renderWebUiHtml(4178,false,market);
const third = `<button>交接</button><script type="module">
  import {handoffDataset} from '/client.js';
  document.querySelector('button').onclick = async () => {
    const receipt = await handoffDataset('${market}', {asset:{title:'工具草稿',summary:'公开说明'},
      members:[new File(['private-1\\nprivate-2\\nprivate-3\\nprivate-4'],'sample.txt')], sampleRate:50});
    document.body.textContent = receipt.status;
  };
</script>`;
const unit = {unit_id:'exp_test',review_status:'approved',privacy:{level:'shareable_redacted',user_approved:true},
  title:'脱敏经验',public_preview:{summary:'已审核经验'}};

async function start() {
  process.env.PORT = '0';
  process.env.ICE_SERVERS = '[]';
  const { serveDemo } = await import('../../market/community/demo/server.js');
  const { seedConfig } = await import('../../market/community/rc2/seed.mjs');
  const { pluginAuth } = await import('../../market/community/rc2/plugin-auth.mjs');
  const config = tools => seedConfig({PORT:'4395', WEB3AI_PLUGIN:'team', WEB3AI_PUBLIC_ORIGIN:market,
    WEB3AI_TOOL_ORIGINS:tools, WEB3AI_LITE_HOME:root},
    join(root,'scripts/team/lite_site.py'),join(root,'board.db'));
  const site = config();
  const plugin = pluginAuth(() => assert.fail('Unexpected signature'),'4395','team',site);
  const did = 'visitor', height = 3777;
  const extension = {sync:{phase:'starting'}, reads:0, status() { this.reads++; return this.sync; },
    handle:() => assert.fail('Unexpected wallet RPC')};
  const server = serveDemo({site,plugin,label:'访客测试',extension,
    forRequest: headers => ({
      did:plugin.requireDid(headers), chainStatus:() => ({mode:'xctest2',height}),
      readSample:listingId => ({listingId,text:'public sample'}),
      read:() => ({did,canSaveAsset:true,identities:[{did,name:'访客',status:'active'}],
        assets:[],trades:[],reviews:[],statements:[],offers:[],demands:[],listings:[],
        chain:{height,team:true,plugin:true,isolated:false,guest:true,offchainListings:true,
          minimum:'100000',commission:'50000',lockFee:'50000',settleFee:'50000'}}),
    }),
  });
  await once(server,'listening');
  return {server,site,config,extension};
}

// Preserve the browser's origin and fetch metadata, then add the trusted TLS proxy headers.
async function proxy(route,port) {
  const request = route.request(), path = new URL(request.url()).pathname;
  const headers = {...await request.allHeaders(),host:new URL(market).host,
    'x-real-ip':'192.0.2.1','x-forwarded-proto':'https'};
  const response = await new Promise((resolve,reject) =>
    http.request({host:'127.0.0.1',port,path,headers,method:request.method()},resolve)
      .on('error',reject).end(request.postDataBuffer()));
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  delete response.headers['transfer-encoding'];
  return route.fulfill({status:response.statusCode,headers:response.headers,body:Buffer.concat(chunks)});
}

async function fixture(route,origin,path) {
  const page = body => route.fulfill({contentType:'text/html; charset=utf-8',body});
  if (origin === tool && path === '/probe') return page(`<p>0</p><script>
    window.addEventListener('message', () => { document.querySelector('p').textContent = 'contacted'; });
  </script>`);
  if (origin === tool) {
    if (path === '/') return page(third);
    if (path === '/client.js') return route.fulfill({contentType:'text/javascript',
      path:join(root,'market/community/integration/tool-handoff.mjs')});
  }
  if (origin === local) {
    if (path === '/') return page(html);
    if (path === '/api/xchain/community/pack') {
      const form = new FormData();
      form.append('units/exp_test/unit.json',new Blob([JSON.stringify(unit)]),'unit.json');
      form.append('units/exp_test/experience.md',new Blob(['private-content']),'experience.md');
      const res = new Response(form);
      return route.fulfill({contentType:res.headers.get('content-type'),body:Buffer.from(await res.arrayBuffer())});
    }
    if (path.startsWith('/api/')) return route.fulfill({json:{config:{},mcpEntryPath:'/cli.js',
      units:[unit],safePending:[],flaggedPending:[],tools:[],usage:[]}});
  }
  if (path === '/favicon.ico') return route.fulfill({status:204});
  throw Error('Unexpected request '+origin+path);
}

async function guest(ctx,site,extension) {
  const page = await ctx.newPage();
  const res = await page.goto(market);
  assert.equal(res.status(),200);
  assert.match(res.headers()['content-security-policy'],/frame-ancestors 'none'/);
  assert.equal(res.headers()['referrer-policy'],'no-referrer');
  const sample = await page.evaluate(async () => {
    const res = await fetch('/api/sample',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({listingId:'sample'})});
    return [res.status,await res.json()];
  });
  assert.deepEqual(sample,[200,{listingId:'sample',text:'public sample'}]);
  console.log('PASS same-origin guest sample POST under no-referrer');
  await page.locator('.page:not([inert]) nav').waitFor();
  assert.equal(await page.locator('[data-mindpack-entry]').getAttribute('href'),local+'/');
  for (const tab of ['demands','trades','plaza']) {
    await page.locator('nav [data-id='+tab+']').click();
    await page.locator('nav .active[data-id='+tab+']').waitFor();
  }
  await page.locator('[data-ws=chain]').click();
  await page.locator('#chain-message[data-state=online]').waitFor();
  assert.match(await page.locator('#chain-mode').innerText(),/xctest2/);
  assert.equal(await page.locator('#chain-height').innerText(),'3,777');
  await page.locator('[data-ws=market]').click();
  await page.locator('[data-wallet-connect]').click();
  const modal = page.locator('[data-plugin-panel]');
  assert.ok((await modal.textContent()).includes(site.wallet.sha256));
  const connect = modal.locator('[data-connect-now]');
  const sync = modal.locator('[data-wallet-sync]');
  await sync.filter({hasText:/钱包正在启动/}).waitFor();
  assert.ok(await connect.isDisabled());
  await modal.getByRole('button',{name:'关闭'}).click();
  await modal.waitFor({state:'detached'});
  const before = extension.reads;
  await page.waitForTimeout(3200);
  assert.equal(extension.reads,before);
  extension.sync = {phase:'indexing',height:3200,target:3777};
  await page.locator('[data-wallet-connect]').click();
  await sync.filter({hasText:'3200 / 3777'}).waitFor();
  assert.deepEqual(await sync.locator('progress').evaluate(p=>[p.value,p.max]),[3200,3777]);
  assert.ok(await connect.isDisabled());
  assert.ok(await modal.locator('a[download]').isVisible());
  // Chromium's separate download process bypasses routing. Read the exact link inside the sandbox.
  const zip = await modal.locator('a[download]').evaluate(async link => {
    const res = await fetch(link.href,{redirect:'error'});
    const digest = await crypto.subtle.digest('SHA-256',await res.arrayBuffer());
    const hash = Array.from(new Uint8Array(digest),n => n.toString(16).padStart(2,'0')).join('');
    return [res.status,res.headers.get('content-disposition'),hash];
  });
  assert.deepEqual(zip,[200,'attachment; filename="'+site.wallet.file+'"',site.wallet.sha256]);
  extension.sync = {phase:'unavailable'};
  await sync.filter({hasText:/自动检查/}).waitFor();
  assert.ok(await connect.isDisabled());
  extension.sync = {phase:'checking',height:3777,target:3777};
  await sync.filter({hasText:/核对交易和协议/}).waitFor();
  assert.ok(await connect.isDisabled());
  extension.sync = {phase:'ready'};
  await sync.waitFor({state:'hidden'});
  assert.ok(await connect.isEnabled());
  assert.equal(await modal.locator('[role=status]').textContent(),'');
  console.log('PASS wallet startup, panel close, real counts, recovery, checks before explicit login');
  await connect.click();
  await modal.locator('[role=status]').filter({hasText:/插件/}).waitFor();
  assert.equal(await page.locator('[data-wallet-did]').count(),0);
  console.log('PASS guest navigation, chain status, site wallet download and missing extension');
  // Bridge restarted between the initial readiness check and login. A fresh
  // read can re-enable login but must not repeat the first extension request.
  await page.evaluate(() => {
    window.walletCalls = [];
    Object.defineProperty(window.chrome,'runtime',{value:{async sendMessage(_, {id,action}) {
      window.walletCalls.push(action);
      return {v:1,id,ok:false,error:{code:'UNAVAILABLE'}};
    }}});
  });
  extension.sync = {phase:'starting'};
  await connect.click();
  await sync.filter({hasText:/钱包正在启动/}).waitFor();
  assert.ok(await connect.isDisabled());
  extension.sync = {phase:'ready'};
  await sync.waitFor({state:'hidden'});
  assert.ok(await connect.isEnabled());
  assert.deepEqual(await page.evaluate(()=>window.walletCalls),['connect']);
  console.log('PASS failed login rechecks readiness without replaying plugin requests');
  await page.close();
}

async function handoff(ctx,origin) {
  const page = await ctx.newPage();
  await page.goto(origin);
  if (origin === local) {
    await page.locator('[data-a=go][data-v=connect]').click();
    await page.locator('[data-a=openMarket]').click();
    await page.locator('[name=unitForSale]').check();
    assert.equal(await page.locator('#marketHost').inputValue(),market);
  }
  const [receiver] = await Promise.all([page.waitForEvent('popup'),
    page.locator(origin === tool ? 'button' : '[data-a=sendMarket]').click()]);
  if (origin === tool) {
    const prompt = receiver.getByRole('dialog',{name:'接收外部工具的草稿？'});
    assert.equal(await prompt.locator('code').textContent(),origin);
    // A scripted click does not express a user decision.
    await prompt.locator('.primary').evaluate(b => b.click());
    assert.ok(await prompt.isVisible());
    await prompt.locator('.primary').click();
  }
  const draft = receiver.locator('dialog[open] form[data-type=list]');
  assert.equal(await draft.locator('[data-handoff-owner]').textContent(),'visitor');
  assert.ok((await draft.textContent()).includes(origin === tool ? tool : 'MindPack'));
  assert.equal(await draft.locator('[name=title]').inputValue(),origin === tool ? '工具草稿' : unit.title);
  assert.match(await draft.locator('[name=fingerprint]').inputValue(),/^dataset-v1:[a-f0-9]{64}$/);
  assert.equal(receiver.url(),market+'/');
  assert.equal(await receiver.evaluate(() => window.opener === null),true);
  if (origin === tool) {
    const sample = await draft.locator('.sample-content').innerText();
    assert.equal(sample.split('\n').length,2);
    assert.match(sample,/private-/);
    await draft.locator('[name=price]').fill('0.01');
    await draft.locator('footer .primary').click();
    await receiver.locator('[data-plugin-panel][open]').waitFor();
    await receiver.keyboard.press('Escape');
    await receiver.locator('[data-plugin-panel]').waitFor({state:'detached'});
  }
  await receiver.keyboard.press('Escape');
  await page.getByText(origin === tool ? 'cancelled' : '已取消').waitFor();
  console.log('PASS guest draft, local preview and cancellation',origin);
  await receiver.close();
  await page.close();
}

async function noHandshake(ctx,action) {
  const opener = await ctx.newPage();
  await opener.goto(tool+'/probe');
  const claim = action === 'spoof' ? 'https://other.example.org' : tool;
  const url = market+'/#handoff='+'a'.repeat(32)+'&tool='+encodeURIComponent(claim);
  const [receiver] = await Promise.all([opener.waitForEvent('popup'),opener.evaluate(url => { window.open(url); },url)]);
  const prompt = receiver.getByRole('dialog',{name:'接收外部工具的草稿？'});
  if (action === 'disabled') {
    await receiver.getByText(/工具草稿无效/).waitFor();
    assert.equal(await receiver.locator('[data-mindpack-entry]').count(),0);
  } else {
    assert.equal(await prompt.locator('code').textContent(),claim);
    if (action === 'cancel') {
      await prompt.getByText('取消').click();
      await receiver.getByText('已取消接收工具草稿').waitFor();
    } else {
      if (action === 'spoof') await prompt.locator('.primary').click();
      await ctx.clock.fastForward(61000);
      await receiver.getByText(/交接超时/).waitFor();
    }
  }
  assert.equal(await receiver.locator('dialog[open]').count(),0);
  assert.equal(await opener.locator('p').textContent(),'0');
  await receiver.close();
  await opener.close();
  console.log('PASS no handshake',action);
}

async function run() {
  const {server,site,config,extension} = await start();
  const errors = [], writes = [];
  let browser;
  try {
    const executablePath = process.env.WALLET_QA_CHROME || process.env.CHROME_BIN;
    browser = await chromium.launch({headless:true,...(executablePath ? {executablePath} : {channel:'chrome'}),
      args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    const ctx = await browser.newContext({serviceWorkers:'block'});
    ctx.setDefaultTimeout(8000);
    ctx.on('page',p => {
      p.on('pageerror',e => errors.push(e.message));
      p.on('console',m => { if (m.type() === 'error') errors.push(m.text()); });
    });
    await ctx.route('**/*',async route => {
      const req = route.request(), {origin,pathname,search} = new URL(req.url());
      try {
        if (req.method() !== 'GET') writes.push([origin,pathname,req.postData()]);
        if (origin === market) {
          if (pathname === '/api/sample') {
            const h = await req.allHeaders();
            assert.equal(req.method(),'POST');
            assert.equal(h.origin,market);
            assert.equal(h.referer,undefined);
          } else assert.equal(req.method(),'GET');
          assert.equal(search,'');
          return await proxy(route,server.address().port);
        }
        return await fixture(route,origin,pathname);
      } catch (e) {
        errors.push(e.message);
        return route.abort();
      }
    });
    await guest(ctx,site,extension);
    await handoff(ctx,tool);
    await handoff(ctx,local);
    await ctx.clock.install();
    await noHandshake(ctx,'cancel');
    await noHandshake(ctx,'timeout');
    assert.deepEqual(errors,[]);
    await noHandshake(ctx,'spoof');
    if (errors.length) assert.match(errors.shift(),/postMessage.*https:\/\/other\.example\.org.*https:\/\/data\.example\.org/);
    site.publicConfig = config('').publicConfig;
    await noHandshake(ctx,'disabled');
    assert.deepEqual(writes,[[market,'/api/sample','{"listingId":"sample"}'],[local,'/api/xchain/community/pack','{"ids":["exp_test"]}']]);
    assert.deepEqual(errors,[]);
    console.log('PASS no script/CSP errors, no publication, signature or original file upload');
  } catch (e) {
    if (errors.length) console.error(errors);
    throw e;
  } finally {
    await browser?.close();
    server.close();
  }
}
run().catch(e => { console.error(e); process.exitCode = 1; });
