// 本机团队 MindPack导航验收，只访问 4797 的空白实例，不操作钱包账户。
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const origin = 'http://127.0.0.1:4797';
const market = 'http://127.0.0.1:4197';
async function run() {
  const pack = origin+'/api/xchain/community/pack';
  for (const source of [null,market,'http://127.0.0.1:4789']) {
    const result = await fetch(pack,{method:'POST',headers:{'Content-Type':'application/json',...(source && {origin:source})},
      body:JSON.stringify({ids:[]})});
    assert.equal(result.status,403);
  }
  assert.equal((await fetch(origin+'/api/config',{headers:{origin:market}})).status,403);
  console.log('PASS 1 4797 拒绝跨端口 API 和无来源导出');
  const chrome = process.env.WALLET_QA_CHROME || path.resolve(__dirname,
    '../../.stage/r5-browsers/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
  const browser = await chromium.launch({executablePath:chrome,headless:true,args:[
    '--disable-background-networking','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--proxy-server=http://127.0.0.1:1','--proxy-bypass-list=<-loopback>;127.0.0.1:4797']});
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror',e=>errors.push(String(e)));
    page.setDefaultTimeout(8000);
    await page.context().route('**/*',route=>{
      if (new URL(route.request().url()).origin === origin && route.request().method()==='GET') return route.continue();
      errors.push('unexpected external request');
      return route.abort();
    });
    await page.goto(origin+'/');
    await page.locator('a[data-ws=market]').waitFor();
    assert.equal(await page.title(),'MindPack · 个人 AI 经验资产库');
    assert.equal(await page.locator('a[data-ws=market]').getAttribute('href'),market+'/');
    assert.equal(await page.locator('.workspace-bar,[data-ws=wallet],[data-ws=assess]').count(),0);
    console.log('PASS 2 独立 MindPack 仅保留返回当前市场的链接');
    await page.locator('[data-a=go][data-v=connect]').click();
    await page.locator('[data-a=openMarket]').click();
    assert.equal(await page.locator('#marketHost').inputValue(),market);
    assert.equal(await page.locator('#marketHost option').count(),1);
    await page.locator('a[href="'+market+'/login.html"]').waitFor();
    assert.deepEqual(errors,[]);
    console.log('PASS 3 上架时固定 4197 并提示同一浏览器登录，未访问真实团队账户或提交数据');
  } finally {await browser.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
