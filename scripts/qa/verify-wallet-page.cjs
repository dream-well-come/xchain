// Exercise download, read-only account projections, UI failures and fee boundaries.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const {createHash} = require('node:crypto');
const path = require('node:path');
const root = path.resolve(__dirname,'../..');
const out = path.join(root,'logs/r9');
const port = process.env.WEB3AI_QA_PORT || '4178';
if (!['4178','4191','4196','4198'].includes(port)) throw Error('Expected an isolated test origin');
const origin = 'http://127.0.0.1:' + port;
const sha = buf => createHash('sha256').update(buf).digest('hex');
let phase=0;
async function run() {
  await fs.mkdir(out,{recursive:true});
  const browser=await chromium.launch({channel:'chrome'});
  try {
    const p=await browser.newPage({viewport:{width:1440,height:950},acceptDownloads:true});
    const errors=[];
    p.on('pageerror',()=>errors.push('script'));
    p.setDefaultTimeout(10000);
    await p.route('**/*',r=>{
      if(new URL(r.request().url()).origin!==origin || r.request().method()!=='GET') {
        errors.push('unexpected write or network'); return r.abort();
      }
      return r.continue();
    });
    const pass=label=>console.log('PASS',++phase,label);
    const $=s=>p.locator('#'+s);
    const stable=()=>p.locator('#wallet-status[data-state=ready]').waitFor();
    const snap=name=>p.screenshot({path:path.join(out,'wallet-'+name+'.png'),fullPage:true});
    const response=await p.goto(origin+'/wallet.html');await stable();
    assert.match(response.headers()['content-security-policy'],/connect-src 'self'/);
    assert.equal(response.headers()['cache-control'],'no-store');
    assert.equal(await p.locator('input[type=password]').count(),0);
    await p.getByText('未检测到',{exact:true}).waitFor();
    assert.equal(await $('identity').locator('option').count(),3);
    await snap('desktop');
    pass('无插件时正确显示下载和安装说明，无密码输入');
    const [dl]=await Promise.all([p.waitForEvent('download'),$('download').click()]);
    const official=await fs.readFile(path.join(root,'wallet',dl.suggestedFilename()));
    const digest=sha(await fs.readFile(await dl.path()));
    assert.ok(digest===sha(official));
    await $('instructions').click();
    assert.equal(await $('checksum').textContent(),digest);
    await $('redetect').click();
    pass('实际下载 ZIP 与打包文件、安装说明校验值一致');
    const http=async (url,opts={})=>fetch(origin+url,{...opts,redirect:'error'});
    const w=await (await http('/api/wallet')).json();
    assert.equal(w.mode,'isolated');
    assert.deepEqual(Object.keys(w).sort(),['address','available','did','height','mode','reserved']);
    await $('show-address').click();
    assert.ok(await $('address').innerText()===w.address);
    assert.match(await $('details').innerText(),/不支持向此类地址转账/);
    await p.keyboard.press('Escape');
    pass('接口字段为只读白名单，地址对应当前身份，明确提示转账限制');
    for(const [url,method,status,headers] of [
      ['/api/wallet','POST',405],['/api/wallet','GET',403,{Origin:'https://example.org'}],
      ['/api/wallet','GET',503,{'X-Demo-Did':'not-a-user'}],['/api/wallet?did=other','GET',404],
      ['/wallet-extension.zip','POST',405],['/wallet/dist/manifest.json','GET',404],
      ['/wallet/vendor/xChain-Chrome-Team.zip','GET',404],['/wallet-extension.zip','GET',403,{Origin:'https://example.org'}]
    ]) assert.equal((await http(url,{method,headers})).status,status);
    pass('拒绝跨域、非 GET、无效身份、任意查询及未公开文件');
    await $('estimate').click();
    assert.equal(await $('price').getAttribute('inputmode'),'decimal');
    assert.equal(await $('range').innerText(),'标价范围 0.00003827 测试币 至 49 测试币');
    await $('price').fill('0.01');
    assert.equal(await $('quote').locator('b').last().innerText(),'0.011 测试币');
    assert.doesNotMatch(await p.locator('body').innerText(),/聪/);
    await snap('fees');
    for(const [price,total] of [['0.00003827','0.00103827'],['1.00000001','1.00100001'],['49','49.001']]) {
      await $('price').fill(price);
      assert.equal(await $('quote').locator('b').last().innerText(),total+' 测试币');
    }
    for(const v of ['0','0.00003826','1e8','0123','49.00000001','-20','0.000038271','1.000000000']) {
      await $('price').fill(v);
      assert.equal(await $('quote').locator('b').count(),0);
      assert.ok(await $('quote').locator('.invalid').isVisible());
    }
    await p.keyboard.press('Escape');
    pass('仅显示测试币，八位精度、标价边界、非法输入和试算合计正确');
    const mock='**/api/wallet';
    for(const data of [null,{...w,did:'x'},{...w,height:-1},{...w,available:'-1'}]) {
      await p.route(mock,r=>r.fulfill(data ? {json:data} : {status:503,body:'{}'}));
      await $('refresh').click();
      await p.locator('#wallet-status[data-state=error]').waitFor();
      assert.equal(await $('amount').innerText(),'—');
      assert.equal(await $('address').textContent(),'');
      assert.ok(await $('estimate').isDisabled() && await $('show-address').isDisabled());
      await p.unroute(mock);await $('refresh').click();await stable();
    }
    pass('503、身份错误、非法高度及非法金额均清空旧余额，重试可恢复');
    await p.evaluate(()=>sessionStorage.setItem('demo-did','expired'));
    await p.reload();await $('reset-identity').click();await stable();
    assert.ok(await $('identity').inputValue()===w.did);
    pass('服务重启后的失效身份必须由用户选择重置');
    for(const width of [320,390,840,960,1024,1440]) {
      await p.setViewportSize({width,height:840});
      if (width===390) await snap('mobile');
      for (const action of ['show-address','instructions','estimate']) {
        await $(action).click();
        assert.ok(await p.locator('dialog[open]').evaluate(d=>d.scrollWidth<=d.clientWidth+1 && d.getBoundingClientRect().right<=innerWidth+1));
        await p.keyboard.press('Escape');
      }
    }
    pass('6 种宽度下的地址、安装与试算对话框无横向溢出');
    assert.deepEqual(errors,[]);
    assert.ok((await (await http('/api/wallet')).json()).height===w.height);
    pass('零页面异常，未发起外部请求、交易或订单，区块高度保持不变');
  } finally {await browser.close();}
}
run().catch(e=>{ console.error('FAIL',phase+1,e.name,String(e.stack).match(/verify-wallet-page\.cjs:\d+/)?.[0]);process.exitCode=1; });
