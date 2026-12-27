/*
 * Real unpacked MV3, fresh profiles, no live wallet requests. Requires Playwright and
 * Chrome for Testing. Run from the integration root with NODE_PATH set when needed:
 *   node scripts/qa/verify-wallet-extension.cjs
 * The addresses, backup data and passphrases are ephemeral. Never print exception
 * messages, browser console lines, request URLs, storage, download names or secrets.
 */
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { spawnSync } = require('node:child_process');
delete process.env.DEBUG;
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '../..');
const stage = path.join(root, '.stage/r5-browsers');
const logs = process.env.QA_LOG_DIR || path.join(root, 'logs/r9');
const extension = path.resolve(root, process.argv[2] || 'wallet/dist');
const executablePath = process.env.WALLET_QA_CHROME ||
  path.join(stage, 'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
const network = 'xctest2';
const local = extension===path.join(root,'wallet/dist');
const gateway = local ? 'http://127.0.0.1:24961' : 'https://wallet.xchain-team.workers.dev';
const metadata = {
  network, genesis:'514f3100cc9c337459762a37d658d8c646fadc1b9aa57a282ab6372f00f24d9e',
  checkpoint:'eb3ff50ffac03f757d5d0d509c9490b299fe24fa843622f079f78607a1b08224',
  teamAnchor:'59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6',
  height:2400, tip:'a'.repeat(64),
};
let current = '初始化';
let passed = 0;
let temp;
const stats = { profiles:0, reads:0, unexpected:0, writes:0, pageErrors:0 };
const qrProof = new Set();
const check = ok => { if (!ok) throw new Error('invariant'); };
const begin = label => { current = label; };
const pass = () => console.log('PASS', ++passed, current);
const secret = () => randomBytes(9).toString('base64url'); // exactly 12 characters
const button = (p,name) => p.getByRole('button',{name,exact:true});
const click = (p,name) => button(p,name).click();
const visible = (p,text) => p.getByText(text,{exact:true}).first().waitFor();
const fill = (p,name,value) => p.locator('input[name='+name+']').fill(value);
const alert = (p,pattern) => p.locator('[role=alert]').filter({hasText:pattern}).waitFor();
const noVault = p => p.evaluate(async()=>!(await chrome.storage.local.get('vault')).vault);
const unlocked = p => p.locator('.account').waitFor();
const locked = p => visible(p,'欢迎回来');
// Build the canonical RC2 test-only output script for a generated address.
function script(address) {
  const symbols = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const payload = [...address.split(':')[1].slice(0,53)]
    .reduce((acc,c) => (acc << 5n) | BigInt(symbols.indexOf(c)),0n) >> 1n;
  check(payload >> 256n === 35n);
  return '76a820' + payload.toString(16).slice(-64) + '88bd';
}
function response(address, kind) {
  const utxo = {amount:100000000,txid:'c'.repeat(64),vout:0,script:script(address)};
  const body = { ...metadata,address,available:0,pending:0,immature:0,feePerKb:1000,dust:3829,utxos:[],history:[] };
  if (kind === 'wrong-network') body.network = 'other';
  if (kind === 'wrong-anchor') body.teamAnchor='0'.repeat(64);
  if (kind === 'missing-anchor') delete body.teamAnchor;
  if (kind === 'wrong-chain') body.checkpoint = '0'.repeat(64);
  if (kind === 'wrong-recipient') body.address = 'other';
  if (kind === 'unconfirmed-chain') body.height = local ? 2072 : 101;
  if (kind === 'inconsistent-balance') body.available = 1;
  if (['funded','duplicate','bad-script','fee-low','dust','pending','changed'].includes(kind)) {
    body.utxos.push(utxo);
    if (kind === 'duplicate') body.utxos.push({...utxo});
    if (kind === 'bad-script') utxo.script = '00';
    if (kind === 'fee-low') body.feePerKb = 999;
    if (kind === 'changed') body.feePerKb = 2000;
    if (kind === 'dust') body.dust++;
    if (kind === 'pending') body.history.push({txid:'d'.repeat(64),delta:-1,fee:null,time:null,height:null,confirmations:0,state:'pending'});
    body.available = body.utxos.reduce((total,r)=>total+r.amount,0);
  }
  return body;
}
async function profile(run) {
  const dir = await fs.mkdtemp(path.join(temp,'profile-'));
  const ctx = await chromium.launchPersistentContext(dir, {
    executablePath, headless:true, acceptDownloads:true, downloadsPath:temp, viewport:{width:850,height:850},
    ignoreDefaultArgs:['--disable-extensions'], args:[
      '--load-extension='+extension, '--disable-extensions-except='+extension,
      '--disable-background-networking','--disable-sync','--disable-component-update','--no-first-run',
      '--host-resolver-rules=MAP * ~NOTFOUND','--proxy-server=http://127.0.0.1:1',
    ]
  });
  try {
    stats.profiles++;
    if (stats.profiles===1) console.log('Chrome for Testing',ctx.browser()?.version(),'Playwright',require('playwright/package.json').version);
    ctx.setDefaultTimeout(6500);
    const mock = { kind:'offline', hits:0 };
    ctx.on('weberror',()=>{stats.pageErrors++;});
    await ctx.route(/^https?:\/\//,async route=>{
      const req = route.request();
      const url = new URL(req.url());
      if (req.method()!=='GET') {
        stats.writes++;
        return route.abort();
      }
      if (url.origin!==gateway || !url.pathname.startsWith('/v1/wallet/') || url.search) {
        stats.unexpected++;
        return route.abort();
      }
      stats.reads++;
      mock.hits++;
      if (mock.kind==='offline') return route.abort('internetdisconnected');
      if (mock.kind==='refuse') return route.fulfill({status:403,json:{}});
      if (mock.kind==='invalid-json') return route.fulfill({status:200,body:'{'});
      if (mock.kind==='retry' && mock.hits===1) return route.fulfill({status:503,json:{}});
      return route.fulfill({status:200,json:response(decodeURIComponent(url.pathname.slice('/v1/wallet/'.length)),mock.kind)});
    });
    const svc = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker',{timeout:25000});
    const id = new URL(svc.url()).host;
    check(/^[a-p]{32}$/.test(id));
    if (extension===path.join(root,'wallet/dist')) check(id==='ihpkbjialaeinjjmineoaipgfkjbgall');
    const url = 'chrome-extension://' + id + '/index.html';
    const open = async () => {
      const p=await ctx.newPage();
      await p.goto(url);
      return p;
    };
    const p=await open();
    for (const old of ctx.pages()) if (old !== p) await old.close();
    check(await p.evaluate(()=>chrome.runtime.getManifest().version==='1.2.0' && chrome.runtime.getManifest().manifest_version===3));
    await button(p,'创建钱包').waitFor();
    check(await noVault(p));
    await run(p,mock,open);
  } finally { await ctx.close(); }
}
async function safeShot(p,name,mask=[]) {
  // Only allow whitelisted states. No receive, backup, payment or account screenshots.
  check(['welcome','settings','reject'].includes(name));
  check(!await p.locator('code, .qr, .account, .mono, .entry, [type=file]').count());
  await p.locator('.shell').screenshot({path:path.join(logs,'extension-'+name+'.png'),
    mask,maskColor:'#d7e1ec',animations:'disabled'});
}
async function credentials(p,a,b=a) {
  await fill(p,'pass',a);
  await fill(p,'repeat',b);
}
async function create(p,key) {
  await credentials(p,key);
  await click(p,'创建并加密');
  await visible(p,'保存加密备份');
  const address = await p.locator('code').innerText();
  check(/^xctesttwo:[a-z0-9]{61}$/.test(address));
  return address;
}
async function backup(p,address,key) {
  const [download] = await Promise.all([p.waitForEvent('download'),click(p,'下载加密备份')]);
  let bytes;
  try { bytes=await fs.readFile(await download.path()); }
  finally { await download.delete(); }
  check(bytes.length<=4096 && !bytes.includes(key));
  const data=JSON.parse(bytes.toString());
  check(Object.keys(data).sort().join(',')==='address,ciphertext,format,iterations,iv,kdf,network,salt');
  check(data.address===address && data.network===network && data.kdf==='PBKDF2-SHA256');
  check(Number.isSafeInteger(data.iterations) && data.iterations>=100000);
  for (const [k,n] of [['iv',12],['salt',16],['ciphertext',48]]) check(Buffer.from(data[k],'base64').length===n);
  check(await p.evaluate(async value=>{
    const {vault}=await chrome.storage.local.get('vault');
    return Object.keys(value).every(k=>vault[k]===value[k]) && Object.keys(vault).length===Object.keys(value).length;
  },data));
  return bytes;
}
async function unlock(p,key,ok=true) {
  await locked(p);
  await fill(p,'pass',key);
  await click(p,'解锁');
  if(ok) await unlocked(p);
  else {
    await alert(p,/密码错误/);
    check(await p.locator('[name=pass]').inputValue()==='');
    await locked(p);
  }
}
async function receive(p,address) {
  await click(p,'收款');
  if (local) {
    await p.getByText(/本机不提供水龙头/).waitFor();
    check(!await button(p,'领取测试币').count());
  }
  const label=p.locator('code.address');
  await label.waitFor();
  check(await label.innerText()===address);
  const qr=p.locator('.qr');
  await qr.locator('svg, canvas').waitFor();
  const decoded=await qr.evaluate(async node=>{
    if(!('BarcodeDetector' in window)) return false;
    try {
      const detector=new BarcodeDetector({formats:['qr_code']});
      const image=node.querySelector('canvas,svg');
      const width=720;
      const canvas=document.createElement('canvas');
      canvas.width=canvas.height=width;
      const g=canvas.getContext('2d');
      g.fillStyle='white';g.fillRect(0,0,width,width);
      const src = new Image();
      src.src=image.tagName.toLowerCase()==='canvas' ? image.toDataURL()
        :'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(new XMLSerializer().serializeToString(image));
      await src.decode();
      g.imageSmoothingEnabled=false;
      g.drawImage(src,48,48,width-96,width-96);
      const [result]=await detector.detect(canvas);
      return result?.rawValue===document.querySelector('code.address').textContent;
    } catch { return false; }
  });
  if (!decoded) {
    // A native independent QR decoder reads only a pipe. No QR or address is saved to disk.
    const bytes=await qr.screenshot();
    const decoder=
      'import Foundation\nimport CoreImage\nlet data=FileHandle.standardInput.readDataToEndOfFile()\n'+
      'let image=CIImage(data:data)!\nlet ctx=CIContext(options:[.useSoftwareRenderer:true])\n'+
      'let scan=CIDetector(ofType:CIDetectorTypeQRCode,context:ctx,options:[CIDetectorAccuracy:CIDetectorAccuracyHigh])!\n'+
      'if let result=scan.features(in:image).first as? CIQRCodeFeature { print(result.messageString ?? "") }\n';
    const result=spawnSync('/usr/bin/swift',['-module-cache-path',path.join(temp,'swift-cache'),'-e',decoder],{
      input:bytes,encoding:'utf8',timeout:70000,stdio:['pipe','pipe','pipe']});
    check(result.status===0 && result.stdout.trim()===address);
  }
  qrProof.add(decoded ? 'BarcodeDetector' : 'CoreImage');
  await click(p,'返回');
  await unlocked(p);
}
async function run(){
  await fs.mkdir(stage,{recursive:true});
  await fs.mkdir(logs,{recursive:true});
  const manifest=JSON.parse(await fs.readFile(path.join(extension,'manifest.json'),'utf8'));
  if(local){
    check(manifest.host_permissions.join(',')==='http://127.0.0.1/*');
    check(manifest.content_security_policy.extension_pages.split(';').map(v=>v.trim())
          .filter(v=>v.startsWith('connect-src')).join(',')==='connect-src '+gateway);
    check(!manifest.optional_host_permissions && manifest.permissions.join(',')==='storage');
  }
  check(manifest.version==='1.2.0' && manifest.manifest_version===3);
  console.log('MV3',manifest.version,extension===path.join(root,'wallet/dist')?'统一扩展':'只读原始发行物','仅本机离线测试');
  temp=await fs.mkdtemp(path.join(stage,'ephemeral-'));
  try {
    const key=secret(), next=secret(), wrong=secret();
    let address, before, after, recipient;
    begin('全新独立资料加载 MV3 钱包');
    await profile(async(p,mock,open)=>{
      await safeShot(p,'welcome'); pass();
      await click(p,'创建钱包');
      for (const [name,a,b,msg] of [
        ['拒绝 11 字符短密码',key.slice(1),key.slice(1),/至少需要 12/],
        ['去除首尾空白后不足下限',key.slice(1)+' ',key.slice(1)+' ',/至少需要 12/],
        ['拒绝两次输入不一致',key,wrong,/不一致/],
      ]) {
        begin(name);
        await credentials(p,a,b);
        await click(p,'创建并加密');
        await alert(p,msg);
        check(await noVault(p) && await p.locator('[name=pass]').inputValue()==='' && await p.locator('[name=repeat]').inputValue()==='');
        pass();
      }
      await safeShot(p,'reject',[p.locator('.pass')]);
      begin('恰好 12 个字符可创建一次性测试钱包');
      address=await create(p,key); pass();
      begin('断网仍可导出加密文件，字段符合白名单，内容与本地加密记录一致');
      before=await backup(p,address,key); pass();
      begin('断网显示重试并禁用转账');
      await click(p,'进入钱包');
      await p.locator('.message').filter({hasText:/无法连接钱包服务/}).waitFor();
      check(await button(p,'转账').isDisabled() && mock.hits>=1); pass();
      begin('离线收款二维码解码与完整地址一致');
      await receive(p,address); pass();
      begin('手动锁定，拒绝错误密码，正确解锁后可用');
      await click(p,'设置'); await safeShot(p,'settings'); await click(p,'锁定钱包');
      await unlock(p,wrong,false); await unlock(p,key); pass();
      begin('单独标签必须解锁，一处锁定后其他标签同步上锁');
      const second=await open();
      await unlock(second,key);
      await click(p,'设置'); await click(p,'锁定钱包');
      await locked(p); await locked(second);
      await second.close(); await unlock(p,key); pass();
      begin('刷新页面自动上锁并保留原账户');
      await p.reload(); await unlock(p,key);
      await receive(p,address); pass();
      begin('拒绝复用旧密码及错误当前密码');
      await click(p,'设置'); await click(p,'修改密码');
      for(const [old,proposed,reason] of [[key,key,/不同的新密码/],[wrong,next,/密码错误/]]) {
        await fill(p,'old',old); await credentials(p,proposed); await click(p,'保存新密码'); await alert(p,reason);
      }
      pass();
      begin('改密生成新加密备份，地址保持一致，旧密码无法解锁新钱包');
      await fill(p,'old',key);await credentials(p,next);await click(p,'保存新密码');
      await visible(p,'保存加密备份');
      after=await backup(p,address,next);
      for(const k of ['salt','iv','ciphertext']) check(JSON.parse(before)[k]!==JSON.parse(after)[k]);
      await click(p,'进入钱包');await click(p,'设置');await click(p,'锁定钱包');
      await unlock(p,key,false);await unlock(p,next);pass();
    });
    begin('第二份临时资料独立生成一次性收款方');
    await profile(async p=>{
      await click(p,'创建钱包');
      recipient=await create(p,secret());
      check(recipient!==address);pass();
    });
    await verifyRestores({before,after,key,next,wrong,address,recipient});
    begin('所有 HTTP 请求均由测试隔离层处理，未触发写请求、广播或领币');
    check(stats.unexpected===0 && stats.writes===0 && stats.pageErrors===0 && stats.reads>0);
    pass();
    console.log('QR',...qrProof);
  } finally {
    await fs.rm(temp,{force:true,recursive:true,maxRetries:4,retryDelay:200});
    console.log('临时资料已清理，隔离统计', JSON.stringify(stats));
  }
  console.log('PASS 全部完成',passed);
}
async function recover(p,bytes,key,rejection) {
  await p.locator('[type=file]').setInputFiles({ name:'vault.json',mimeType:'application/json',buffer:bytes });
  await fill(p,'pass',key);
  await click(p,'恢复钱包');
  if(rejection) {
    await alert(p,rejection);
    check(await noVault(p) && (await p.locator('[name=pass]').inputValue())==='');
  } else {
    await unlocked(p);
    await visible(p,'已恢复钱包，余额与交易记录将自动同步。');
  }
}
async function verifyRestores({before,after,key,next,wrong,address,recipient}) {
  begin('旧备份在全新资料中恢复');
  await profile(async(p,mock)=>{
    await click(p,'恢复钱包');
    const vault=JSON.parse(before);
    for(const [label,bytes,passphrase,reason] of [
      ['空文件',Buffer.alloc(0),key,/无法读取备份/],
      ['超过文件长度上限',Buffer.alloc(4097),key,/大小异常/],
      ['错误网络标记',Buffer.from(JSON.stringify({...vault,network:'other'})),key,/无法读取备份/],
      ['多余明文字段',Buffer.from(JSON.stringify({...vault,unexpected:1})),key,/无法读取备份/],
      ['缺失密文字段',Buffer.from(JSON.stringify({...vault,ciphertext:undefined})),key,/无法读取备份/],
      ['备份密文受损',Buffer.from(JSON.stringify({...vault,ciphertext:(vault.ciphertext.startsWith('a')?'b':'a')+vault.ciphertext.slice(1)})),key,/密码错误或备份已损坏/],
      ['错误密码',before,wrong,/密码错误或备份已损坏/],
      ['改密后的新密码不可用于旧备份',before,next,/密码错误或备份已损坏/],
    ]) {
      begin('恢复拒绝 '+label+'，不覆盖本机数据');
      await recover(p,bytes,passphrase,reason); pass();
    }
    begin('旧备份使用原密码恢复，收款地址与二维码逐字一致');
    await recover(p,before,key);await receive(p,address);pass();
    await networkChecks(p,mock);
    await transferChecks(p,mock,address,recipient);
  });
  begin('新备份独立恢复');
  await profile(async(p,mock,open)=>{
    await click(p,'恢复钱包');
    await recover(p,after,key,/密码错误或备份已损坏/);
    await recover(p,after,next);
    await receive(p,address); pass();
    begin('模拟浏览器时钟验证闲置 5 分钟自动上锁');
    await p.clock.install({time:new Date()});
    await p.reload();await unlock(p,next);
    await p.clock.fastForward(298000);
    await unlocked(p);
    await p.clock.fastForward(4000);
    await locked(p);pass();
  });
}
async function refresh(p,mock,kind) {
  mock.kind=kind;mock.hits=0;
  const first=p.waitForResponse(res=>res.request().method()==='GET' && res.url().startsWith(gateway+'/v1/wallet/'));
  await click(p,'刷新');
  await first;
  await p.locator('[aria-label=刷新]:enabled').waitFor();
}
async function networkChecks(p,mock) {
  for(const [kind,name,reason] of [
    ['refuse','服务拒绝连接',/拒绝连接/],
    ['invalid-json','响应内容损坏',/服务响应不完整/],
    ['wrong-network','网络名称不符',/网络或区块校验失败/],
    ['wrong-recipient','钱包地址不符',/网络或区块校验失败/],
    ['wrong-chain','链检查点不符',/网络或区块校验失败/],
    ['wrong-anchor','团队链锚点不符',/网络或区块校验失败/],
    ['missing-anchor','缺少团队链锚点',/网络或区块校验失败/],
    ['unconfirmed-chain','高度低于最低要求',/网络或区块校验失败/],
    ['inconsistent-balance','余额与可用记录不一致',/账目未能核对/],
  ]){
    begin(name+'时禁止转账');
    await refresh(p,mock,kind);
    await p.locator('.message').filter({hasText:reason}).waitFor();
    check(await button(p,'转账').isDisabled());pass();
  }
  begin('503 自动重试一次后同步，零余额不能转账');
  await refresh(p,mock,'retry');
  await p.locator('footer .live').waitFor();
  check(mock.hits>=2 && await button(p,'转账').isDisabled());pass();
  if(local) {
    begin('本机接口同步后不提供水龙头，未显示领币入口');
    await p.getByText(/此版本不提供水龙头/).waitFor();
    check(!await button(p,'领取测试币').count());pass();
  }
  begin('待确认转出存在时阻止二次转账');
  await refresh(p,mock,'pending');
  await p.getByText(/上一笔转账尚未确认/).waitFor();
  check(await button(p,'转账').isDisabled());pass();
  begin('余额可用后同步失效，展示旧数据且禁止继续转账');
  await refresh(p,mock,'funded');
  check(await button(p,'转账').isEnabled());
  await refresh(p,mock,'refuse');
  await p.locator('.message').filter({hasText:/当前为上次同步数据/}).waitFor();
  check(await button(p,'转账').isDisabled());pass();
  begin('刷新恢复；隐藏、重新显示金额');
  await refresh(p,mock,'funded');
  await click(p,'隐藏或显示余额');
  check(await p.locator('.amount strong').innerText()==='••••');
  await click(p,'隐藏或显示余额');
  check(await p.locator('.amount strong').innerText()!=='••••');pass();
}
async function transferChecks(p,mock,address,recipient) {
  await click(p,'转账');
  const amount=p.locator('input[inputmode=decimal]');
  const to=p.locator('textarea');
  const submit=async(dest,value)=>{
    await to.fill(dest);await amount.fill(value);
    await click(p,'核对转账');
  };
  for(const [label,dest,value,reason,kind='funded'] of [
    ['无效收款地址','invalid','0.01',/完整的/],
    ['本人地址',address,'0.01',/另一个钱包/],
    ['零值',recipient,'0',/核对转账金额/],
    ['负数',recipient,'-1',/请输入正数/],
    ['非法前导零',recipient,'01',/请输入正数/],
    ['小数位超限',recipient,'0.000000001',/最多保留/],
    ['科学计数形式',recipient,'1e-2',/请输入正数/],
    ['超过网络金额上限',recipient,'21000000.00000001',/核对转账金额/],
    ['低于最小输出 0.00000001 测试币',recipient,'0.00003828',/低于网络最小输出/],
    ['未预留手续费',recipient,'1',/余额不足/],
    ['最低费率以下',recipient,'0.01',/费率或最小输出/,'fee-low'],
    ['不匹配的最小输出',recipient,'0.01',/费率或最小输出/,'dust'],
    ['输入归属不符',recipient,'0.01',/不属于本钱包/,'bad-script'],
    ['重复输入',recipient,'0.01',/重复输入/,'duplicate'],
  ]){
    begin('转账预检拒绝 '+label);
    mock.kind=kind;
    await submit(dest,value);await alert(p,reason);
    check(!await button(p,'确认签名并发送').count());pass();
  }
  begin('恰好最小输出可进入核对页，取消后无写请求');
  mock.kind='funded';await submit(recipient,'0.00003829');
  await visible(p,'确认转账');await visible(p,'找零回本钱包');await visible(p,'手续费');
  check(await p.locator('.panel code').innerText()===recipient);
  await click(p,'取消转账');await amount.waitFor();
  check(stats.writes===0);pass();
  begin('确认前费用发生变化，签名前拦截且无待发送记录');
  await submit(recipient,'0.01');await visible(p,'确认转账');
  // A changed mock quote is rejected before signing. Every non-GET request is also blocked.
  mock.kind='changed';
  await click(p,'确认签名并发送');
  await alert(p,/可用资金或手续费发生变化/);
  check(await p.evaluate(async()=>!(await chrome.storage.local.get('sending')).sending));
  check(stats.writes===0);pass();
}

run().catch(error=>{
  const line=String(error.stack||'').match(/verify-wallet-extension\.cjs:(\d+)/)?.[1]||'?';
  console.error('FAIL',current,'检查位置',line,error.name==='TimeoutError'?'超时':'未通过');
  process.exitCode=1;
});
