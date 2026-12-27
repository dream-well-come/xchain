// 本机真实 HTTP 和浏览器会话测试。只使用随机测试授权与模拟钱包返回，不连接节点。
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const out = path.resolve(__dirname,'../../logs/r9');
const port = 4397;
const origin = 'http://127.0.0.1:' + port;
process.env.PORT = String(port);
let step=0;
const pass=message=>console.log('PASS',++step,message);
async function run() {
  const {teamAuth} = await import('./rc2/team-auth.mjs');
  const {serveDemo} = await import('./demo/server.js');
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'r9-auth-'));
  const roles=['seller','buyer','refund'];
  const access = Object.fromEntries(roles.map(role=>[role,randomBytes(32).toString('base64url')]));
  const ids = Object.fromEntries(roles.map(role=>[role,randomBytes(32).toString('hex')]));
  const address='xctesttwo:yv4lcyh7k73amq37v0mpqrjzn2h7remm6em9jxy6z40k8gsquetesf6yxw8ul';
  const marketAddress='xctesttwo:pve6cgvhvvhz60lfwqwkw9nzv89nrhrphgw6avhs0fw6quna4rx06yvtsahs7';
  const actions=[];
  let server, browser;
  try {
    await fs.mkdir(out,{recursive:true});
    await fs.writeFile(path.join(root,'access.json'),JSON.stringify(access),{mode:0o600});
    await fs.writeFile(path.join(root,'identities.json'),JSON.stringify(ids),{mode:0o600});
    const team=teamAuth(root,port);
    let firstRead = true;
    server=serveDemo({team, label:'团队鉴权测试',
      forRequest:async headers=>{
        const did=team.requireDid(headers),name=did===ids.buyer?'测试买家':'测试卖家';
        return {did,
          wallet:async()=>{
            if (firstRead) {firstRead=false;throw Error('模拟换块');}
            return {mode:'team',network:'xctest2',connected:true,did,name,height:2501,address,marketAddress,
            reserved:'0',pending:'0',ordinary:'200000000',market:'0',available:'200000000',history:[],unresolved:[]}; },
          read:async()=>({did,identities:[{did,name}],chain:{team:true,isolated:false,height:2501},trades:[],listings:[]}),
          execute:async data=>{actions.push(data);return {status:'saved'};},
          walletAction:async (op,data)=>{
            actions.push(op);
            if (op==='quote') return {...data,fee:'3885',change:'198996115',total:'1003885',quoteId:'c'.repeat(64)};
            return {txId:'d'.repeat(64),status:'pending'};
          }};
      },
    });
    await once(server,'listening');
    const http=(url,data,cookie,source=origin)=>fetch(origin+url,{
      method:data?'POST':'GET',headers:{...(source && {origin:source}),...(data && {'content-type':'application/json'}),...(cookie && {cookie})},
      body:data ? JSON.stringify(data) : undefined,
    });
    for (const path of ['/api/community','/api/wallet','/api/chain-status','/api/session','/api/ice','/api/wallet/quote']) {
      assert.equal((await http(path)).status,401);
    }
    for (const path of ['/api/transfer','/api/community','/api/wallet/send','/api/wallet/retry','/api/signals']) {
      assert.equal((await http(path,{})).status,401);
    }
    const l=await http('/api/login',{token:access.buyer});
    assert.equal(l.status,200);
    const cookie=l.headers.get('set-cookie').split(';')[0];
    for (const path of ['/api/community','/api/transfer','/api/presence','/api/signals','/api/sample']) {
      assert.equal((await http(path,{actor:ids.seller},cookie)).status,403);
    }
    for (const path of ['/api/wallet/quote','/api/wallet/send','/api/wallet/retry','/api/login']) {
      for (const source of ['http://127.0.0.1:4178',null]) assert.equal((await http(path,{},cookie,source)).status,403);
    }
    assert.equal(actions.length,0);
    assert.equal((await http('/api/logout',{},cookie)).status,200);
    assert.equal((await http('/api/wallet',null,cookie)).status,401);
    pass('未授权、伪造身份、跨端口和无来源提交均被阻断，注销后会话失效');
    const chrome = process.env.WALLET_QA_CHROME || path.resolve(__dirname,'../../.stage/r5-browsers/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
    browser = await chromium.launch({executablePath:chrome,headless:true,
      args:['--disable-background-networking','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--proxy-server=http://127.0.0.1:1','--proxy-bypass-list=<-loopback>;127.0.0.1:'+port]});
    const pages=[],errors=[];
    for(const role of ['buyer','seller']){
      const page=await browser.newPage({viewport:{width:390,height:880}});
      page.setDefaultTimeout(10000);
      page.on('pageerror',()=>errors.push('页面异常'));
      page.on('request',r=>{
        if ([...Object.values(access)].some(value=>r.url().includes(value))) errors.push('URL 泄露授权码');
      });
      pages.push(page);
      if(role==='buyer'){
        await page.goto(origin+'/wallet.html',{waitUntil:'commit'});
        await page.waitForURL(origin+'/login.html');
        await page.locator('#login').waitFor();
        await page.screenshot({path:path.join(out,'team-login.png')});
        await page.locator('#token').fill(access.buyer);
        await page.locator('#login button').click();
      }else{
        await fs.writeFile(path.join(root,'preview.html'),'<a rel="noreferrer" href="'+origin+'/login.html#token='+access.seller+'">登录</a>',{mode:0o600});
        await page.goto('file://'+path.join(root,'preview.html'));
        await page.locator('a').click();
      }
      await page.waitForURL(origin+'/wallet.html');
      if (role==='buyer') {
        await page.locator('#wallet-status[data-state=error]').waitFor();
        assert(await page.locator('#start-send').isDisabled());
      }
      await page.locator('#wallet-status[data-state=ready]').waitFor();
      assert.deepEqual(actions,[]);
      assert.equal(await page.locator('#team-profile').textContent(),role==='buyer'?'测试买家':'测试卖家');
      assert(!await page.evaluate(()=>Boolean(document.cookie)));
      assert(!await page.evaluate(()=>Boolean(location.hash)));
    }
    pass('登录跳转、首次 503 自动恢复、授权码输入及本机文件片段访问通过，页面不可读取会话 Cookie');
    const [buyer,seller]=pages;
    await buyer.locator('#start-send').click();
    await buyer.locator('#recipient').fill('xctesttwo:y03shlsxuh5vucrrlljzhgufq03dnt4ne7pkp5kdkqzp4ta98ws4vaada4dyf');
    await buyer.locator('#send-amount').fill('0.01');
    await buyer.locator('#check-send').click();
    await buyer.locator('#confirm-send').click();
    await buyer.locator('#receipt').waitFor();
    assert.deepEqual(actions,['quote','send']);
    await buyer.keyboard.press('Escape');
    pass('真实同源 POST 与会话通过，模拟服务仅收到一次报价和一次确认');
    await seller.locator('#team-profile').click();
    await seller.locator('#logout').click();
    await seller.locator('#login').waitFor();
    assert.equal(await seller.evaluate(async()=> (await fetch('/api/wallet')).status),401);
    assert.equal(await buyer.evaluate(async()=> (await (await fetch('/api/session')).json()).role),'buyer');
    assert.deepEqual(errors,[]);
    pass('独立浏览器会话身份隔离，一方退出不影响另一方，未在 HTTP URL 发送片段授权码');
  } finally {
    if(browser) await browser.close();
    if(server?.listening) await new Promise(resolve=>server.close(resolve));
    await fs.rm(root,{recursive:true,force:true});
  }
}
run().catch(e=>{console.error('FAIL',step+1,e.name,e.stack?.match(/verify-team-session\.cjs:\d+/)?.[0]);process.exitCode=1;});
