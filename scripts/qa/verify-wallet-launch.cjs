// Verify the launcher routes independently of Chrome profiles or a running market.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '../..');
const file = process.argv.includes('--source') ? 'wallet/src/launch.ts' : 'wallet/dist/worker.js';
let worker = fs.readFileSync(path.join(root, file), 'utf8');
if (file.endsWith('.ts')) {
  const esbuild=require(path.join(root,'wallet/upstream/extension/node_modules/esbuild'));
  worker=esbuild.buildSync({bundle:true,entryPoints:[path.join(root,file)],write:false,target:'chrome120'}).outputFiles[0].text;
}
const opened = [];
let receive;
const chrome = {
  runtime: {
    getManifest: () => ({version:'1.2.0'}),
    getURL: name => 'chrome-extension://test/'+name,
    onInstalled: {addListener() {}},
    onMessage: {addListener() {}},
    onMessageExternal: {addListener(fn) {receive=fn;}},
  },
  tabs: {onUpdated:{addListener(){}},onRemoved:{addListener(){}},async create({url}) {opened.push(url);}},
};
vm.runInNewContext(worker,{chrome,URL});
const sender = port => {
  const origin='http://127.0.0.1:'+port;
  return {origin,url:origin+'/wallet.html',frameId:0};
};
const version={action:'web3ai.version'}, local={action:'web3ai.local'}, open={action:'web3ai.open'};
(async()=>{
  for(const port of [4173,4178,4191,4196,4197,4198]){
    const page=sender(port);
    let reply;
    assert.strictEqual(receive(version,page,v=>{reply=v;}),false);
    assert.strictEqual(reply.version,'1.2.0');
    assert.strictEqual(receive(local,page,v=>{reply=v;}),false);
    assert.strictEqual(reply.gateway,'xctest2-local-r9');
    const count=opened.length;
    assert.strictEqual(receive(open,page,v=>{reply=v;}),true);
    assert.strictEqual(receive(open,page,assert.fail),false);
    await new Promise(resolve=>setImmediate(resolve));
    assert.strictEqual(reply.opened,true);
    assert.strictEqual(opened.length,count+1);
    assert.strictEqual(opened[count],'chrome-extension://test/index.html');
    console.log('PASS',port,'版本、固定入口唤起、连续点击去重');
  }
  const team={...sender(4197), tab:{id:7}, url:'http://127.0.0.1:4197/'};
  const capability={action:'web3ai.capabilities'};
  let accepted;
  for (const hash of ['','#trades','#list/1']){
    assert.strictEqual(receive(capability,{...team,url:team.url+hash},v=>{accepted=v.funding;}),false);
    assert.strictEqual(accepted,1);
    accepted=undefined;
  }
  for(const rejected of [
    {...team,url:team.url+'index.html'},{...team,url:team.url+'?query=x'},
    {...team,url:team.url+'wallet.html'},{...team,origin:sender(4198).origin},
    {...team,url:'http://127.0.0.1:4198/',origin:sender(4198).origin},
    {...team,frameId:1},{...team,id:'another'},{...team,tab:undefined}
  ]){
    assert.strictEqual(receive(capability,rejected,assert.fail),false);
    assert.strictEqual(receive({action:'web3ai.fund',proposal:{}},rejected,assert.fail),false);
  }
  console.log('PASS 仅 4197/ 或 # 路由主框架能检测备款授权能力');
  const valid=sender(4196);
  const disallowed=[sender(4195),sender(4199),{...valid,id:'external'},
    {...valid,frameId:1},{...valid,url:undefined},{...valid,origin:sender(4197).origin},
    {...valid,url:valid.url+'?redirect=x'},{...valid,url:valid.url+'#other'},
    {...valid,url:valid.origin+'/chain.html'},
    {...valid,origin:'http://localhost:4196',url:'http://localhost:4196/wallet.html'}];
  for(const source of disallowed) for (const message of [version,local,open]){
    assert.strictEqual(receive(message,source,assert.fail),false);
  }
  for(const message of [{...open,url:'data:,'},{...version,extra:true},{action:'web3ai.sign'},{action:'web3ai.account'},null,{}]){
    assert.strictEqual(receive(message,valid,assert.fail),false);
  }
  await new Promise(resolve=>setImmediate(resolve));
  assert.strictEqual(opened.length,6);
  console.log('PASS',file,'拒绝其他来源、路径、框架、参数、签名或账户请求');
})().catch(e=>{console.error(e);process.exitCode=1;});
