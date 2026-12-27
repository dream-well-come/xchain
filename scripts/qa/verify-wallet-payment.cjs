/* Run from the integration root with Playwright in NODE_PATH. Browser HTTP is
 * intercepted before transport. Only disposable, locally mined coins are used. */
'use strict';
delete process.env.DEBUG;
const {chromium} = require('playwright');
const {randomBytes} = require('node:crypto');
const {spawn} = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {createInterface} = require('node:readline');
const root = path.resolve(__dirname,'../..');
const chrome = process.env.WALLET_QA_CHROME || path.join(root,'.stage/r5-browsers/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
const extension = path.join(root,'wallet/dist');
// A new offline chain cannot have the team's historical checkpoint or anchor.
// Use a synthetic history prefix only at the isolated test boundary. Shift
// displayed heights by that prefix and compare receipts at real node heights.
const prefix = 2073;
function testHistory(s) {
  return {...s,...historicalFixture,height:s.height+prefix,
    history:s.history.map(h=>({...h,height:h.height==null?null:h.height+prefix}))};
}
const historicalFixture = {
  checkpoint:'eb3ff50ffac03f757d5d0d509c9490b299fe24fa843622f079f78607a1b08224',
  teamAnchor:'59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6',
};
const gateway = 'http://127.0.0.1:24961';
const check = ok=>{ if (!ok) throw Error('invariant'); };
const button = (p,name)=>p.getByRole('button',{name,exact:true});
const click = (p,name)=>button(p,name).click();
const money = n=>(n/1e8).toFixed(8);
const stats = {reads:0,preflight:0,broadcast:0,failed:0,pageErrors:0};
const contexts = [];
const upgrade = process.argv.includes('--upgrade');
const retry = upgrade || process.argv.includes('--retry');
const count = retry ? 2 : 1;
let step = '初始化', childLine = 0, receipt, request, temp, ready=false;

async function wallet(role, existing) {
  const upgradeSender=upgrade && role==='sender';
  const old=upgradeSender && !existing;
  const endpoint=old?'https://wallet.xchain-team.workers.dev':gateway;
  const app=upgradeSender?path.join(temp,'upgrade'):extension;
  if(upgradeSender) {
    const r8=process.env.WALLET_QA_R8 || path.join(root,'.stage/r8/Web3AI-Local/wallet/dist');
    await fs.cp(old?r8:extension,app,{recursive:true});
  }
  const context = await chromium.launchPersistentContext(path.join(temp,role),{
    executablePath:chrome,headless:true,acceptDownloads:false,viewport:{width:850,height:850},
    ignoreDefaultArgs:['--disable-extensions'],args:[
      '--load-extension='+app,'--disable-extensions-except='+app,
      '--disable-background-networking','--disable-sync','--disable-component-update','--no-first-run',
      '--host-resolver-rules=MAP * ~NOTFOUND','--proxy-server=http://127.0.0.1:1',
    ],
  });
  contexts.push(context);
  context.setDefaultTimeout(12000);
  context.on('weberror',()=>stats.pageErrors++);
  let address=existing?.address;
  await context.route(/^https?:\/\//,async route=>{
    try {
      const req=route.request(), u=new URL(req.url());
      check(u.origin===endpoint && !u.search && !u.hash);
      // The backup page starts synchronisation before the second profile exists.
      if (!ready && req.method()==='GET' && u.pathname.startsWith('/v1/wallet/')) {
        return route.abort('internetdisconnected');
      }
      check(address && ready);
      let result;
      if (req.method()==='GET') {
        stats.reads++;
        if (retry && role==='sender' && receipt && u.pathname==='/v1/tx/'+receipt) {
          result=await request({op:'lookup',txid:receipt});
        } else {
          check(decodeURIComponent(u.pathname)==='/v1/wallet/'+address);
          result=testHistory(await request({op:'read',address}));
        }
      } else {
        check(role==='sender' && req.method()==='POST' && /^\/v1\/(preflight|broadcast)$/.test(u.pathname));
        const op=u.pathname.slice(4), body=req.postDataJSON();
        check(Object.keys(body).join(',')==='raw' && ++stats[op]<=count);
        result=await request({op,raw:body.raw});
        check(!receipt || result.txid===receipt);
        if (op==='broadcast') {
          receipt=result.txid;
          if (retry && stats.broadcast===1) {
            check(result.detail.includes('广播结果未知'));
            return route.fulfill({status:503,json:{detail:result.detail}});
          }
        }
      }
      await route.fulfill({status:200,json:result});
    } catch {
      stats.failed++;
      await route.abort().catch(()=>{});
    }
  });
  const worker=context.serviceWorkers()[0] || await context.waitForEvent('serviceworker',{timeout:25000});
  const id=new URL(worker.url()).host;
  check(id==='ihpkbjialaeinjjmineoaipgfkjbgall');
  const page=await context.newPage();
  await page.goto('chrome-extension://'+id+'/index.html');
  for (const other of context.pages()) if (other!==page) await other.close();
  check(await page.evaluate(()=>chrome.runtime.getManifest().version==='1.2.0' &&
     chrome.runtime.getManifest().manifest_version===3));
  if(existing){
    check(await page.evaluate(()=>chrome.runtime.getManifest().version_name==='1.2.0 · Web3AI R9'));
    await page.locator('input[name=pass]').fill(existing.password);
    await click(page,'解锁');
    await page.locator('.entry').first().getByText('待核查').waitFor();
    check(await page.evaluate(async txid=>(await chrome.storage.local.get('sending')).sending?.txid===txid,receipt));
    return {page,address};
  }
  await click(page,'创建钱包');
  const password=randomBytes(18).toString('base64url');
  for (const name of ['pass','repeat']) await page.locator('input[name='+name+']').fill(password);
  await click(page,'创建并加密');
  address=await page.locator('code').innerText();
  check(/^xctesttwo:[a-z0-9]{61}$/.test(address));
  return {page,address,password};
}

async function balances(page, available, pending=0, legacy=false) {
  const display=legacy?n=>String(n/1e8):money;
  await page.waitForFunction(([a,b,z])=>{
    const fields=[...document.querySelectorAll('.breakdown b')].map(n=>n.innerText);
    return fields.join(',')===[a,b,z].join(',') && document.querySelector('footer .live');
  },[display(available),display(pending),display(0)]);
}

async function test() {
  step='新建两个独立临时资料';
  const sender=await wallet('sender'), recipient=await wallet('recipient');
  check(sender.address!==recipient.address);
  let a=sender.page;
  const b=recipient.page;
  console.log('PASS Chrome for Testing',contexts[0].browser().version(),'MV3 1.2.0，两份临时资料');
  step='本机出块并等待奖励成熟';
  const initial=await request({op:'setup',sender:sender.address,recipient:recipient.address});
  ready=true;
  await click(a,'进入钱包');
  await click(b,'进入钱包');
  await balances(a,initial.value,0,upgrade); await balances(b,0);
  console.log('PASS 本机禁用 P2P 节点，100 次确认，可用 50 枚，另一钱包余额为 0');
  step='核实临时市场账户地址兼容性';
  await click(a,'转账');
  await a.locator('textarea').fill(initial.market);
  await a.locator('input[inputmode=decimal]').fill('0.01');
  await click(a,'核对转账');
  await a.locator('[role=alert]').filter({hasText:/普通币收款地址/}).waitFor();
  check(!stats.preflight && !stats.broadcast && !await button(a,'确认签名并发送').count());
  console.log('PASS 兼容限制已复现，扩展拒绝市场 P2SH32 账户地址，未预检或提交');
  step='核对普通币收款方、手续费、找零';
  const amount=1000000, fee=initial.fee, change=initial.value-amount-fee;
  await a.locator('textarea').fill(recipient.address);
  await click(a,'核对转账');
  await button(a,'确认签名并发送').waitFor();
  check(await a.locator('.panel code').innerText()===recipient.address);
  for(const [label,value] of [['手续费',fee],['找零回本钱包',change],['总支出',amount+fee]]) {
    check(await a.locator('.row').filter({hasText:label}).locator('strong').innerText()===(upgrade?String(value/1e8):money(value)+' 测试币'));
  }
  check(!stats.preflight && !stats.broadcast);
  step='真实签名、节点预检与仅本机提交';
  await click(a,'确认签名并发送');
  await button(a,'返回钱包').waitFor();
  check(receipt && await a.locator('.panel code').innerText()===receipt);
  await click(a,'返回钱包');
  if (retry) {
    step='核对加密原交易并手动补交';
    await a.locator('.entry').first().getByText('待核查').waitFor();
    check(await button(a,'转账').isDisabled());
    check(await a.evaluate(async txid=>{
      const j=(await chrome.storage.local.get('sending')).sending;
      return j?.txid===txid && j.sealed?.ciphertext?.length>0 && !('raw' in j);
    }, receipt));
    if(upgrade){
      step='R8 联调版带待核查记录升级至 R9';
      await a.context().close();
      a=(await wallet('sender',sender)).page;
      console.log('PASS R8 临时账户与未结加密记录原目录更新至 R9 后正常解锁，切至本机接口');
    }
    await a.locator('.entry').first().click();
    await button(a,'仅提交原交易').waitFor();
    check(await a.locator('.panel code').last().innerText()===receipt);
    check(stats.preflight===1 && stats.broadcast===1);
    await click(a,'仅提交原交易');
    await button(a,'返回钱包').waitFor();
    check(await a.locator('.panel code').innerText()===receipt);
    await click(a,'返回钱包');
    console.log('PASS 广播超时显示待核查，禁用新转账，签名密文保留。点击仅提交原交易后逐字节核对签名及交易编号一致');
  }
  await click(b,'刷新');
  await balances(a,0,change); await balances(b,0,amount);
  check(await button(a,'转账').isDisabled() && await button(b,'转账').isDisabled());
  console.log('PASS 扩展确认前无写入，签名交易由节点验签并原样进入独立交易池，双方待确认金额与预期一致');
  step='入块后双端余额与回执';
  const result=await request({op:'confirm'});
  check(result.amount===amount && result.change===change);
  for (const [p,value] of [[a,change],[b,amount]]) {
    await click(p,'刷新');
    await balances(p,value);
    await p.locator('.entry').first().getByText(/已确认.*1 次/).waitFor();
    check(await button(p,'转账').isEnabled());
    await p.locator('.entry').first().click();
    await button(p,'复制交易编号').waitFor();
    check(await p.locator('.panel code').last().innerText()===receipt);
    check(await p.locator('.row').filter({hasText:'区块高度'}).locator('strong').innerText()===String(result.height+prefix));
    if (p===a) {
      check(await p.locator('.panel code').first().innerText()===recipient.address);
      check(await p.locator('.row').filter({hasText:'整笔手续费'}).locator('strong').innerText()===money(fee)+' 测试币');
    }
  }
  check(await a.evaluate(async()=>!(await chrome.storage.local.get('sending')).sending));
  check(stats.preflight===count && stats.broadcast===count && !stats.failed && !stats.pageErrors);
  console.log('PASS 高度',result.height,'原输入已花费，收款',money(amount),'手续费',money(fee),'找零',money(change),'双钱包已确认，整链校验通过');
  console.log('PASS 两端详情交易编号及区块高度一致，转出端显示的收款地址及手续费正确');
  console.log('PASS HTTP 全部本地拦截，预检和提交各',count,'次，节点最终仅接受一笔，未连接外部服务');
}

async function run() {
  console.log('使用离线独立节点和本地模拟钱包网关，团队历史 checkpoint、teamAnchor 和 2073 区块前缀为固定测试数据，未验证团队链。');
  const apiPython = process.env.WALLET_QA_API_PYTHON || path.join(root,'.runtime/wallet-python/bin/python');
  await fs.access(apiPython, fs.constants.X_OK);
  temp=await fs.mkdtemp(path.join(os.tmpdir(),'web3ai-wallet-payment-'));
  const args = [path.join(__dirname,'verify-wallet-api.py'),retry?'--pipe-retry':'--pipe'];
  console.log('使用官方团队 SDK、源码钱包 API、SQLite 索引和隔离节点，浏览器请求经本机测试转发。');
  const child=spawn(apiPython,['-IB',...args],{
    env:{PATH:process.env.PATH,HOME:temp,TMPDIR:temp,XCHAIN_OPENSSL_LIB:path.join(root,'.runtime/lib/libcrypto.3.dylib')},
    stdio:['pipe','pipe','ignore'],
  });
  const closed=new Promise(resolve=>child.on('close',resolve));
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  child.stdin.on('error',()=>{});
  let queue=Promise.resolve();
  request=data=>{
    queue=queue.then(async()=>{
      check(child.stdin.writable);
      child.stdin.write(JSON.stringify(data)+'\n');
      const line=await lines.next();
      check(!line.done);
      const result=JSON.parse(line.value);
      if (result.failure) { childLine=result.failure; throw Error('node'); }
      return result;
    });
    return queue;
  };
  try { await test(); }
  finally {
    await Promise.allSettled(contexts.map(c=>c.close()));
    child.stdin.end();
    const status=await closed;
    await fs.rm(temp,{force:true,recursive:true,maxRetries:5,retryDelay:200});
    console.log('临时浏览器资料及节点目录已清理');
    if (!childLine) check(status===0);
  }
}
run().catch(error=>{
  const line=String(error.stack||'').match(/verify-wallet-payment\.cjs:(\d+)/)?.[1]||'?';
  console.error('FAIL',step,'JS',line,'Python',childLine,'统计',JSON.stringify(stats));
  process.exitCode=1;
});
