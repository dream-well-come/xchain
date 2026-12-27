import entry from './worker.mjs'
import assert from 'node:assert/strict'
let calls=0, checks=0;
for (const site of ['wallet','faucet']){
 const base='https://'+site+'.xchain-team.workers.dev';
 const env={SITE:site,ORIGIN:{async fetch(url,init){
    calls++;
    assert.equal(init.headers.get('x-xchain-client'),'192.0.2.1')
    assert.equal(init.headers.get('authorization'),null)
    assert.equal(init.redirect,'manual')
    assert(url.startsWith(base.replace('https','http')+'/'))
    if (site==='wallet')assert.equal(init.headers.get('cookie'),null)
    if(url.endsWith('/login')) return new Response('',{status:303,headers:{Location:'/','Set-Cookie':'test=1'}})
    return new Response('{}',{status:200})
 }}};
 async function run(path,status,method='GET',headers={},body){
    const r=await entry.fetch(new Request(base+path,{method,headers:{...headers,'cf-connecting-ip':'192.0.2.1','X-Xchain-Client':'198.51.100.2',authorization:'example'},body}),env)
    assert.equal(r.status,status);checks++;
    if(status===303)assert.equal(r.headers.get('set-cookie'),'test=1')
 }
 await run('/rpc',404)
 await run('/?',site==='faucet'?200:404)
 await run('/login?try=1',403)
 if(site==='wallet'){
    await run('/v1/status',200)
    await run('/v1/status',403,'GET',{origin:'https://evil.example'})
    await run('/v1/wallet/xctesttwo%3A'+'a'.repeat(61),200,'GET',{origin:'chrome-extension://'+'a'.repeat(32)})
    await run('/v1/preflight',200,'POST',{'content-type':'application/json'},'{}')
    await run('/v1/broadcast',413,'POST',{'content-type':'application/json'},'0'.repeat(200130))
    await run('/v1/broadcast',415,'POST',{},'{}')
 }else{
    await run('/login',403,'POST',{origin:'https://evil.example'},'')
    await run('/login',303,'POST',{origin:base,'content-type':'application/x-www-form-urlencoded'},'test')
    await run('/claim',413,'POST',{origin:base,'content-type':'application/json'},'0'.repeat(513))
    await run('/session',200,'GET',{'x-team-page':'1'})
 }
}
console.log('offline worker assertions',checks,'mock calls',calls)
