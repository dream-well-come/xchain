// The only allowed browser request is GET /v1/status. No account is created.
'use strict';
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const root=path.resolve(__dirname,'../..');
const extension=path.join(root,'wallet/dist');
const chrome=process.env.WALLET_QA_CHROME || path.join(root,'.stage/r5-browsers/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
const base='http://127.0.0.1:24961';
async function run(){
  const direct=process.argv.length===3 && process.argv[2]==='--team-status';
  if(!direct) assert.equal(process.env.WEB3AI_TEST_RPC,'temporary');
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'web3ai-qa-bridge-'));
  let ctx, reads=0, blocked=0;
  try {
    ctx=await chromium.launchPersistentContext(temp,{
      executablePath:chrome, headless:true, acceptDownloads:false,
      ignoreDefaultArgs:['--disable-extensions'],
      args:['--load-extension='+extension,'--disable-extensions-except='+extension,
        '--disable-background-networking','--disable-sync','--disable-component-update','--no-first-run',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--proxy-server=http://127.0.0.1:1',
        '--proxy-bypass-list=<-loopback>;127.0.0.1:24961'],
    });
    await ctx.route(/^https?:\/\//,r=>{
      const req=r.request();
      if(req.url()!==base+'/v1/status'||req.method()!=='GET'){blocked++;return r.abort();}
      reads++;
      return r.continue();
    });
    const sw=ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker',{timeout:20000});
    const origin='chrome-extension://ihpkbjialaeinjjmineoaipgfkjbgall';
    assert.equal(sw.url(),origin+'/worker.js');
    const p=await ctx.newPage();
    await p.goto(origin+'/index.html');
    await p.getByRole('button',{name:'创建钱包',exact:true}).waitFor({timeout:10000});
    const height=await p.evaluate(async url=>{
      const r=await fetch(url+'/v1/status',{credentials:'omit',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(10000)});
      const s=await r.json();
      return r.ok && r.headers.get('cache-control')==='no-store' &&
        s.genesis==='514f3100cc9c337459762a37d658d8c646fadc1b9aa57a282ab6372f00f24d9e' &&
        s.checkpoint==='eb3ff50ffac03f757d5d0d509c9490b299fe24fa843622f079f78607a1b08224' &&
        s.network==='xctest2' && s.teamAnchor==='59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6' ? s.height : null;
    },base);
    assert.ok(Number.isSafeInteger(height) && (direct?height>=2073:height===2073) && reads===1&&!blocked);
    console.log('PASS Chrome MV3 直接 GET 127.0.0.1:24961/v1/status，集成后端返回 200，',
      direct?'团队链':'临时 RPC','高度',height,'创世块、检查点及团队锚点一致，无账户操作或交易提交');
  } finally {
    if(ctx) await ctx.close();
    await fs.rm(temp,{recursive:true,force:true,maxRetries:3});
  }
}
run().catch(e=>{console.error('FAIL Chrome loopback',e.name);process.exitCode=1;});
