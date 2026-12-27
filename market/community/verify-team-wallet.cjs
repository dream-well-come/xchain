// 使用隔离 Chrome 配置和合成数据，所有请求在浏览器层截获。不访问个人钱包或团队链。
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const dir = path.resolve(__dirname,'../../logs/r9');
const origin = 'http://127.0.0.1:4197';
const address = 'xctesttwo:yv4lcyh7k73amq37v0mpqrjzn2h7remm6em9jxy6z40k8gsquetesf6yxw8ul';
const marketAddress = 'xctesttwo:pve6cgvhvvhz60lfwqwkw9nzv89nrhrphgw6avhs0fw6quna4rx06yvtsahs7';
const other = 'xctesttwo:y03shlsxuh5vucrrlljzhgufq03dnt4ne7pkp5kdkqzp4ta98ws4vaada4dyf';
const did = 'a'.repeat(64), name = '测试买家', height = 2571;
const chain = { team:true, isolated:false, height, minimum:'3827', maximum:'4900000000', commission:'0',
  lockFee:'50000',settleFee:'50000',fundingFee:'50000',offchainListings:true,identityStatus:'active' };
const txId = 'c'.repeat(64), quoteId = 'd'.repeat(64), seller = 'b'.repeat(64), lid = '4'.repeat(64);
const wallet = { mode:'team', network:'xctest2',connected:true, name,did, height,address,marketAddress,
  available:'123456789', ordinary:'100000000', market:'23456789', reserved:'1100000', pending:'50000',
  history:[{txId,height:height-1,confirmations:2,amount:'-123456'}],unresolved:[] };
const listing = {id:lid,seller,active:true,mode:'bundle',delivery:'key',tags:['门店'],license:'use',price:'1000000',offchain:true,
  title:'测试样例 · 门店月度销售数据',summary:'用于端到端测试的合成记录。',fingerprint:'sha256:'+'1'.repeat(64),publishedAt:Date.now()};
const state = {did,chain,identities:[{did,name,status:'active'},{did:seller,name:'测试卖家',status:'active'}],
  assets:[],listings:[listing],trades:[{buyer:did,seller,id:'5'.repeat(64),listingId:lid,network:'xctest2',status:'pending',amount:'1000000'}],
  demands:[],offers:[],reviews:[],statements:[],vectorModels:[],pendingRecords:[]};
const headers = { 'Content-Security-Policy':"default-src 'self'; connect-src 'self'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'" };
const q = { address:other,amount:'1000000',fee:'3885',total:'1003885',change:'98996115',quoteId };
const types = {'.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.html':'text/html'};
let phase = 0;
async function run() {
  const chrome = process.env.WALLET_QA_CHROME || path.resolve(__dirname,
    '../../.stage/r5-browsers/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
  await fs.mkdir(dir,{recursive:true});
  const browser = await chromium.launch({executablePath:chrome, headless:true,
    args:['--disable-background-networking','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND','--proxy-server=http://127.0.0.1:1']});
  try {
    const p = await browser.newPage({viewport:{width:1440,height:1050}});
    p.setDefaultTimeout(8000);
    const errors = [];
    p.on('pageerror', e=>errors.push(String(e)));
    let failRead = true, mode = 'xctest2';
    let requests = 0, quotes = 0, sent = 0, retry = 0, unauthorized = false, wrong = false;
    await p.route('**/*', async r=>{
      const url = new URL(r.request().url()), name = url.pathname;
      try {
        assert.equal(url.origin,origin);
        if (name.startsWith('/api/')) {
          if (unauthorized) return r.fulfill({json:{error:'未登录'},status:401});
          assert(!r.request().headers()['x-demo-did']);
          if (name === '/api/wallet') {
            assert.equal(r.request().method(),'GET');
            requests++;
            if (failRead) {failRead=false;return r.fulfill({status:503,json:{error:'状态待核实'}});}
            return r.fulfill({json:wallet});
          }
          if (name === '/api/chain-status') return r.fulfill({json:{mode,height}});
          if (name === '/api/community') return r.fulfill({json:state});
          const input = r.request().postDataJSON();
          assert.equal(r.request().method(),'POST');
          if (name === '/api/wallet/quote') {
            assert.deepEqual(input,{did,address:other,amount:q.amount});quotes++;
            return r.fulfill({json:wrong ? {...q,total:'1000000'} : q});
          }
          if (name === '/api/wallet/send') {
            assert.deepEqual(input,{did,address:other,amount:q.amount,quoteId});sent++;
            return r.fulfill({json:{txId:quoteId,status:'pending'}});
          }
          if (name === '/api/wallet/retry') {
            assert.deepEqual(input,{did,txId:quoteId});retry++;
            return r.fulfill({json:{txId:quoteId,status:'pending'}});
          }
          throw Error('unexpected API');
        }
        if (name === '/login.html') return r.fulfill({contentType:'text/html',body:'login'});
        assert.equal(r.request().method(),'GET');
        const pathname = name === '/' ? '/index.html' : name;
        assert(/^\/(?:[\w-]+\.html|(?:src|demo)\/[\w-]+\.(?:js|css|svg))$/.test(pathname));
        return r.fulfill({path:path.join(__dirname,pathname),contentType:types[path.extname(pathname)],
          headers: name === '/wallet.html' ? headers : {}});
      } catch(e) {errors.push(String(e)); return r.abort();}
    });
    const pass = name=>console.log('PASS',++phase,name);
    const byId = id=>p.locator('#'+id);
    const ready = ()=>p.locator('#wallet-status[data-state=ready]').waitFor();
    const capture = name=>p.screenshot({path:path.join(dir,'team-mock-'+name+'.png'),fullPage:!name.includes('payment')});
    const fits = async ()=>assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1 &&
      ![...document.querySelectorAll('dialog[open]')].some(d=>d.scrollWidth>d.clientWidth+1)));
    await p.addInitScript(()=>sessionStorage.setItem('demo-did','stale'));
    await p.goto(origin+'/wallet.html');
    await p.locator('#wallet-status[data-state=error]').waitFor();
    assert(await byId('start-send').isDisabled());
    assert.match(await byId('wallet-status').textContent(),/自动重试/);
    await ready();
    assert.equal(requests,2);
    assert.equal(sent+quotes+retry,0);
    assert.equal(await p.locator('a[data-ws=distill]').getAttribute('href'),'http://127.0.0.1:4797/');
    pass('钱包首次 503 后只读重试，恢复前禁用转账，忽略旧演示身份且不自动发款');
    assert.equal(await byId('amount').textContent(),'1.23456789');
    assert.equal(await byId('ordinary').textContent(),'1');
    assert.equal(await byId('market').textContent(),'0.23456789');
    assert.equal(await byId('pending').textContent(),'0.0005');
    assert.equal(await byId('reserved').textContent(),'0.011');
    assert(await byId('identity').isHidden());
    assert.match(await byId('history').textContent(),/−0\.00123456 测试币/);
    assert.match(await byId('records').textContent(),/标价 0\.01 测试币/);
    assert.doesNotMatch(await p.locator('body').textContent(),/聪/);
    assert.equal(await p.locator('.balance').evaluate(n=>getComputedStyle(n).backgroundSize),'cover');
    await capture('wallet');
    await byId('mask').click();
    assert(!/1\.23456789|0\.23456789|0\.00123456/.test(await p.locator('body').innerText()));
    await byId('mask').click();
    pass('团队身份不可模拟切换，钱包两类资产、资金状态与流水正确，隐藏金额有效');
    await byId('show-address').click();
    assert.equal(await byId('address').textContent(),address);
    await p.locator('#market-info summary').click();
    assert.equal(await byId('market-address').textContent(),marketAddress);
    await p.keyboard.press('Escape');
    await byId('estimate').click();
    assert.equal(await byId('price').inputValue(),'0.01');
    assert.match(await byId('quote').innerText(),/0\.0115 测试币/);
    assert.equal(await byId('range').innerText(),'标价范围 0.00003827 测试币 至 49 测试币');
    for (const amount of ['0.00003826','0.000038271','49.00000001','1e-2','0001','-0.01']) {
      await byId('price').fill(amount);
      assert.equal(await p.locator('#quote b').count(),0);
    }
    await byId('price').fill('0.00003827');
    assert.match(await byId('quote').innerText(),/0\.00153827 测试币/);
    assert.doesNotMatch(await p.locator('body').innerText(),/聪/);
    await p.keyboard.press('Escape');
    pass('收款地址类型分明，测试币试算覆盖八位精度与上下限');
    await byId('start-send').click();
    await byId('recipient').fill(address);
    await byId('send-amount').fill('0.01');
    await byId('check-send').click();
    await p.getByText('请使用其他账户的收款地址').waitFor();
    await byId('recipient').fill(other);
    for (const amount of ['1e-2','0.010000001','0','01','1.23456790']) {
      await byId('send-amount').fill(amount);
      await byId('check-send').click();
      assert.equal(quotes,0);
      assert.doesNotMatch(await byId('send').innerText(),/聪/);
    }
    await byId('send-amount').fill('0.01');
    wrong = true;
    await byId('check-send').click();
    await p.getByText(/转账报价与当前账户/).waitFor();
    assert.equal(sent,0);
    wrong = false;
    await byId('check-send').click();
    await byId('confirm-send').waitFor();
    assert.match(await byId('payment-preview').innerText(),/0\.01003885 测试币/);
    assert.match(await byId('payment-preview').innerText(),/0\.00003885 测试币/);
    assert.doesNotMatch(await byId('send').innerText(),/聪/);
    await byId('edit-send').click();
    await byId('check-send').click();
    await byId('confirm-send').waitFor();
    assert.equal(sent,0);
    pass('错址、科学计数和不一致报价阻断，取消确认无写入');
    for (const width of [320,390,840,960,1024,1440]) {
      await p.setViewportSize({width,height:900});
      await fits();
      if (width===390) await capture('payment-mobile');
    }
    await byId('confirm-send').evaluate(b=>{b.click();b.click();});
    await byId('receipt').waitFor();
    assert.equal(sent,1);
    assert.equal(await byId('tx-id').textContent(),quoteId);
    assert.match(await byId('receipt-state').textContent(),/等待团队链确认/);
    await p.keyboard.press('Escape');
    await ready();
    pass('重复点击确认只提交一次，回执区分待确认，6 档宽度无横向溢出');
    const before = requests;
    wallet.unresolved = [{txId:quoteId,purpose:'send'}];
    await p.locator('#unresolved button').waitFor();
    assert(requests > before);
    await p.locator('#unresolved button').click();
    await byId('confirm-send').click();
    await byId('receipt').waitFor();
    assert.equal(retry,1);assert.equal(sent,1);
    wallet.unresolved = [];
    await p.keyboard.press('Escape');
    await ready();
    pass('自动刷新发现未知交易，只能重交原交易号');
    await p.setViewportSize({width:390,height:850});
    await capture('wallet-mobile');
    await p.goto(origin+'/');
    await p.locator('.grid [data-action=buy]').click();
    assert.match(await p.locator('dialog').innerText(),/本机授权账户 测试买家/);
    assert.match(await p.locator('dialog').innerText(),/0\.0115 测试币/);
    assert.doesNotMatch(await p.locator('dialog').innerText(),/聪/);
    await fits();
    assert(await p.locator('header .switch').count()===0);
    await p.keyboard.press('Escape');
    await p.locator('[data-action=tab][data-id=demands]').click();
    await p.locator('[data-action=demand]').click();
    await p.locator('[name=budget]').fill('1.23456789');
    assert.equal(await p.locator('[name=budget]').inputValue(),'1.23456789');
    assert.doesNotMatch(await p.locator('dialog').innerText(),/聪/);
    await fits();
    pass('市场不展示演示身份切换，交易确认展示钱包身份和费用，需求预算保留八位测试币小数');
    await p.goto(origin+'/chain.html');
    await p.locator('#chain-message[data-state=online]').waitFor();
    assert.equal(await byId('chain-mode').textContent(),'团队测试链 xctest2');
    assert.equal(await p.locator('a[data-ws=distill]').getAttribute('href'),'http://127.0.0.1:4797/');
    mode = 'isolated';
    await byId('refresh-chain').click();
    await p.locator('#chain-message[data-state=offline]').waitFor();
    assert.equal(await byId('chain-height').textContent(),'—');
    mode = 'xctest2';
    await byId('refresh-chain').click();
    await p.locator('#chain-message[data-state=online]').waitFor();
    pass('节点页仅认 xctest2，误连隔离链清空高度，恢复后显示团队链，导航配对 4797');
    unauthorized=true;
    for(const pathname of ['/','/wallet.html','/chain.html']){
      await p.goto(origin+pathname,{waitUntil:'commit'});
      await p.waitForURL(origin+'/login.html');
    }
    assert.deepEqual(errors,[]);
    pass('会话失效时市场、钱包和节点页跳转身份验证，全程无外网请求');
  } finally {await browser.close();}
}
run().catch(e=>{console.error('FAIL',phase+1,e);process.exitCode=1;});
