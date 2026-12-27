// For R9's two bound QA roles only. Never create a second transaction on restart.
const fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict')
const {chromium}=require('playwright')
const home=process.env.WEB3AI_HOME, dir=path.resolve(__dirname,'../../logs/r9')
const origin='http://127.0.0.1:4197', load=name=>JSON.parse(fs.readFileSync(path.join(home,name+'.json')))
const accounts=load('profiles'),auth=load('access'),did=load('identities')
const pending=path.join(home,'transfer-quote.json'),done=path.join(home,'transfer-receipt.json')
const persist=(p,d)=>fs.writeFileSync(p,JSON.stringify(d,null,2),{flag:'wx',mode:0o600,flush:true})
const pause=ms=>new Promise(r=>setTimeout(r,ms))
async function main() {
  assert.equal(process.argv[2],'--team')
  const chrome=await chromium.launch({executablePath:process.env.WALLET_QA_CHROME,headless:true})
  try {
    const pages={}
    for(const role of ['seller','buyer']){
      const page=pages[role]=await chrome.newPage({viewport:{width:1400,height:980}})
      page.setDefaultTimeout(50000)
      await page.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort())
      await page.goto(origin+'/login.html')
      await page.locator('#token').fill(auth[role])
      await page.locator('#login button').click()
      await page.waitForURL(origin+'/wallet.html')
      await page.locator('#wallet-status[data-state=ready]').waitFor()
      assert.match(await page.locator('#network').innerText(),/xctest2/)
      console.log('Authenticated',role,'team balance',await page.locator('#amount').innerText())
    }
    const {seller,buyer}=pages
    await seller.locator('#show-address').click()
    const address=await seller.locator('#address').innerText()
    assert.equal(address,accounts.seller.address)
    const read=async role=>{
      let wallet
      for(let attempt=0; attempt<4; attempt++){
        const result=await pages[role].evaluate(async()=>{const r=await fetch('/api/wallet');return [r.status,await r.json()]})
        if(result[0]!==503){assert.equal(result[0],200);wallet=result[1];break}
        await pause(2000)
      }
      assert.ok(wallet)
      assert.equal(wallet.did,did[role]);assert.equal(wallet.mode,'team')
      assert.equal(wallet.address,accounts[role].address)
      return wallet
    }
    const [s,b]=await Promise.all([read('seller'),read('buyer')])
    if (!fs.existsSync(pending)) {
      assert.equal(b.available,'2550000');assert.equal(s.available,'450000')
      await buyer.locator('#start-send').click()
      await buyer.locator('#recipient').fill(address)
      await buyer.locator('#send-amount').fill('0.001')
      const preview=buyer.waitForResponse(origin+'/api/wallet/quote')
      await buyer.locator('#check-send').click()
      const q=await (await preview).json()
      assert.equal(q.address,address);assert.equal(q.amount,'100000')
      assert.equal(q.fee,'3885');assert.equal(q.total,'103885')
      await buyer.locator('#confirm-send').waitFor()
      const box=await buyer.locator('#payment-preview').innerText()
      assert.ok(box.includes(address)&&box.includes('0.001')&&box.includes('0.00003885'))
      await buyer.screenshot({path:path.join(dir,'team-send-preview.png'),fullPage:true})
      persist(pending,q)
      const receipt=buyer.waitForResponse(origin+'/api/wallet/send')
      await buyer.locator('#confirm-send').click()
      const r=await (await receipt).json()
      assert.match(r.txId,/^[0-9a-f]{64}$/);persist(done,r)
      console.log('Confirmed by test buyer. Submitted',r.txId,q.amount,q.fee)
      await buyer.locator('#tx-id').waitFor()
      assert.equal(await buyer.locator('#tx-id').innerText(),r.txId)
      await buyer.locator('dialog[open]').press('Escape')
    }
    assert.ok(fs.existsSync(done),'Check the previously submitted quote. No retry.')
    const {txId}=load('transfer-receipt')
    await seller.locator('dialog[open]').press('Escape')
    for(let i=0;i<100;i++){
      const [x,y]=await Promise.all([read('seller'),read('buyer')])
      const rows=[x,y].map(w=>w.history.find(row=>row.txId===txId))
      if(rows.every(r=>r?.confirmations>0)){
        assert.equal(rows[0].height,rows[1].height)
        assert.equal(rows[0].amount,'100000');assert.equal(rows[1].amount,'-103885')
        console.log('PASS team transfer confirmed',txId,'height',rows[0].height,'seller +100000 buyer -103885')
        await buyer.locator('#refresh').click()
        await buyer.locator('#wallet-status[data-state=ready]').waitFor()
        await buyer.screenshot({path:path.join(dir,'team-wallet.png'),fullPage:true})
        return
      }
      await pause(8000)
    }
    throw Error('waiting for team block')
  } finally {await chrome.close()}
}
main().catch(error=>{console.error(error.name,String(error.stack).match(/team-send.cjs:(\d+)/)?.[1]);process.exitCode=1})
