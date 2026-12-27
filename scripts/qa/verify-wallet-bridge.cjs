// Read-only Chrome for Testing check. Run the integrated isolated market first.
// With Playwright on NODE_PATH, run node scripts/qa/verify-wallet-bridge.cjs
'use strict';
delete process.env.DEBUG;
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const root = path.resolve(__dirname,'../..');
const stage = path.join(root,'.stage/r5-browsers');
const extension = path.join(root,'wallet/dist');
const executablePath = process.env.WALLET_QA_CHROME || path.join(stage,
  'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
const id = 'ihpkbjialaeinjjmineoaipgfkjbgall';
const entry = 'chrome-extension://' + id + '/index.html';
const port = process.env.WEB3AI_QA_PORT || '4178';
if (!['4178','4191','4196','4197','4198'].includes(port)) throw Error('Expected an isolated test origin');
const origin = 'http://127.0.0.1:'+port;
const version = '1.2.0';
const stats = { reads:0, blocked:0, writes:0, errors:0, unexpectedTabs:0 };
let phase = '初始化', checks = 0;
const start = label => { phase = label; };
const pass = () => console.log('PASS', ++checks, phase);
const verify = condition => { if (!condition) throw Error('invariant'); };

async function send(page, message) {
  return page.evaluate(({id,message})=>new Promise(resolve=>{
    const timer = setTimeout(()=>resolve('timeout'),3000);
    chrome.runtime.sendMessage(id,message,response=>{
      clearTimeout(timer);
      const error = chrome.runtime.lastError;
      if (response == null) return resolve('denied');
      if (message.action==='web3ai.local' && !error && Object.keys(response).join(',')==='gateway' &&
          response.gateway==='xctest2-local-r9') return resolve('local-r9');
      resolve(!error && Object.keys(response).join(',')==='version' && response.version==='1.2.0'
        ? 'version-only' : 'unexpected');
    });
  }),{id,message});
}
async function run(){
  await fs.mkdir(stage,{recursive:true});
  const out = path.join(root,'logs/r9');
  await fs.mkdir(out,{recursive:true});
  const dir = await fs.mkdtemp(path.join(stage,'bridge-'));
  let ctx;
  try {
    start('临时资料加载指定联调版 MV3 扩展，版本和预览发行物一致');
    const manifest=JSON.parse(await fs.readFile(path.join(extension,'manifest.json'),'utf8'));
    verify(manifest.manifest_version===3 && manifest.version===version && manifest.action.default_popup==='index.html');
    const response = await fetch(origin+'/wallet-extension.zip',{redirect:'error'});
    verify(response.ok && response.headers.get('content-type')==='application/zip');
    const local = await fs.readFile(path.join(root,'wallet','Web3AI-xChain-Chrome-'+version+'.zip'));
    verify(Buffer.from(await response.arrayBuffer()).equals(local));
    ctx = await chromium.launchPersistentContext(dir, {
      executablePath, headless:true, acceptDownloads:false, viewport:{width:1440,height:920},
      ignoreDefaultArgs:['--disable-extensions'],
      args:['--load-extension='+extension,'--disable-extensions-except='+extension,
        '--disable-background-networking','--disable-sync','--disable-component-update','--no-first-run',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--proxy-server=http://127.0.0.1:1',
        '--proxy-bypass-list=<-loopback>;127.0.0.1:'+port],
    });
    console.log('Chrome for Testing',ctx.browser()?.version(),'Playwright',require('playwright/package.json').version,'MV3',version);
    ctx.setDefaultTimeout(8500);
    ctx.on('weberror',()=>stats.errors++);
    await ctx.route(/^https?:\/\//,route=>{
      const req = route.request();
      if(req.method()!=='GET') {stats.writes++;return route.abort();}
      if(new URL(req.url()).origin!==origin) {stats.blocked++;return route.abort();}
      stats.reads++;
      return route.continue();
    });
    const worker=ctx.serviceWorkers()[0]||await ctx.waitForEvent('serviceworker',{timeout:25000});
    verify(worker.url()==='chrome-extension://'+id+'/worker.js');
    const initial=await ctx.newPage();
    await initial.goto(entry);
    await initial.getByRole('button',{name:'创建钱包',exact:true}).waitFor();
    verify(await initial.evaluate(()=>chrome.runtime.getManifest().version==='1.2.0'));
    const market=await ctx.newPage();
    for(const p of ctx.pages()) if(p!==market) await p.close();
    pass();
    start(port+' 钱包页识别已安装状态，页面版本、运行中扩展及版本响应一致');
    const http=await market.goto(origin+'/wallet.html');
    verify(http.status()===200);
    await market.locator('#extension-state.ready').waitFor();
    await market.locator('#wallet-status[data-state=ready]').waitFor();
    const launch=market.getByRole('button',{name:'打开团队钱包',exact:true});
    verify(await launch.isVisible() && await market.locator('#download').isHidden());
    verify(await market.locator('#extension-state').innerText()==='已安装');
    verify((await market.locator('.extension .version').innerText()).endsWith('v'+version));
    verify(await send(market,{action:'web3ai.version'})==='version-only');
    verify(await send(market,{action:'web3ai.local'})==='local-r9');
    verify(!await market.locator('dialog[open],input[type=password]').count());
    pass();
    start('联调页已显示唤起入口且无可见地址或交易详情');
    const masked = await market.locator('.order-row').count() ? [market.locator('#records')] : [];
    verify(!/xctesttwo:/i.test(await market.locator('body').innerText()));
    await market.screenshot({path:path.join(out,'bridge.png'),fullPage:true,animations:'disabled',mask:masked,maskColor:'#edf3fb'});
    pass();
    start('真实点击只打开一个固定扩展入口，提供创建与恢复选择，未创建任何账户');
    const [wallet]=await Promise.all([ctx.waitForEvent('page'),launch.click()]);
    await wallet.waitForURL(entry);
    verify(wallet.url()===entry && market.url()===origin+'/wallet.html');
    for(const name of ['创建钱包','恢复钱包']) await wallet.getByRole('button',{name,exact:true}).waitFor();
    const clean=()=>wallet.evaluate(async()=>{
      const state=await chrome.storage.local.get(['vault','sending']);
      return !state.vault && !state.sending && chrome.runtime.getManifest().version==='1.2.0';
    });
    verify(ctx.pages().length===2 && await clean());
    pass();
    const other = await ctx.newPage();
    const page=await other.goto(origin+'/chain.html');
    verify(page.status()===200 && await other.evaluate(()=>typeof chrome.runtime.sendMessage==='function'));
    ctx.on('page',()=>stats.unexpectedTabs++);
    for(const [source,label,msg] of [
      [other,'非钱包页面查询网关',{action:'web3ai.local'}],
      [other,'非钱包页面查询版本',{action:'web3ai.version'}],
      [other,'非钱包页面请求打开',{action:'web3ai.open'}],
      [market,'查询版本附带额外字段',{action:'web3ai.version',extra:true}],
      [market,'打开时指定目标页面',{action:'web3ai.open',url:origin+'/chain.html'}],
      [market,'缺少指令',{}],
      [market,'未知指令',{action:'web3ai.unknown'}],
      [market,'查询账户',{action:'web3ai.account'}],
      [market,'请求签名',{action:'web3ai.sign'}],
    ]) {
      start('拒绝 '+label+'，无有效响应');
      verify(await send(source,msg)==='denied');pass();
    }
    start('拒绝之后合法请求仍有效，扩展仍处于未创建状态，无其他标签和写操作');
    verify(await send(market,{action:'web3ai.version'})==='version-only');
    verify(await clean() && wallet.url()===entry && ctx.pages().length===3);
    verify(stats.reads>0 && stats.writes===0 && stats.errors===0 && stats.blocked===0 && stats.unexpectedTabs===0);
    pass();
  } finally {
    if(ctx) await ctx.close();
    await fs.rm(dir,{recursive:true,force:true,maxRetries:4,retryDelay:250});
    console.log('临时配置已清理，仅允许回环 '+port+' GET',JSON.stringify(stats));
  }
  console.log('PASS 全部完成',checks);
}
run().catch(err=>{
  const line=String(err.stack||'').match(/verify-wallet-bridge\.cjs:(\d+)/)?.[1]||'?';
  console.error('FAIL',phase,'检查位置',line,err.name==='TimeoutError'?'超时':'未通过');
  process.exitCode=1;
});
