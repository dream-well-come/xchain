import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressType, checkTeam, checkReceipt, transferRequest, checkTransfer } from '../src/wallet-team.js';
import { quote } from '../src/wallet-model.js';
import { coins, parseCoins, coinText } from '../src/coins.js';
import { money, coinHint, walletIdentity } from '../src/ui.js';
import { dialog } from '../src/dialogs.js';

// 两个一次性离线测试账户的公开地址，由团队 SDK 生成。
const address = 'xctesttwo:yv4lcyh7k73amq37v0mpqrjzn2h7remm6em9jxy6z40k8gsquetesf6yxw8ul';
const marketAddress = 'xctesttwo:pve6cgvhvvhz60lfwqwkw9nzv89nrhrphgw6avhs0fw6quna4rx06yvtsahs7';
const other = 'xctesttwo:y03shlsxuh5vucrrlljzhgufq03dnt4ne7pkp5kdkqzp4ta98ws4vaada4dyf';
const otherMarket = 'xctesttwo:pdv4pe5yqhm6qv9ty3memmnhq74wk3k9tm45mwpnut0rzmkavx5xzkms49j7s';
const did = 'a'.repeat(64), name = '测试买家', height = 170;
const chain = { team:true, isolated:false, height, minimum:'3827', maximum:'4900000000', commission:'0',
  lockFee:'50000',settleFee:'50000',fundingFee:'50000',offchainListings:true };
const txId = 'c'.repeat(64), quoteId = 'd'.repeat(64);
const wallet = { mode:'team', network:'xctest2',connected:true, name,did, height,address,marketAddress,
  available:'123456789', ordinary:'100000000', market:'23456789', reserved:'10', pending:'1',
  history:[{txId,height:height-1,confirmations:2,amount:'-123456'}],unresolved:[] };
const state = {did,chain,identities:[{did,name}],listings:[],trades:[],demands:[],offers:[]};

test('官方 xctest2 地址校验区分普通地址和市场地址，拒绝错网和校验码异常', () => {
  for (const a of [address,other]) assert.equal(addressType(a),'P2PQH');
  for (const a of [marketAddress,otherMarket]) assert.equal(addressType(a),'P2SH32');
  for (const a of [other.slice(0,-1)+'w',other.slice(0,-1),other.replace('xctesttwo','regtest'),null,'',[],1]) {
    assert.equal(addressType(a),undefined);
  }
});
test('测试币金额在八位精度、最小值与上限间往返无舍入',()=>{
  for (const n of [1n,3827n,3829n,100000000n,100000001n,2099999999999999n,2100000000000000n]) {
    assert.equal(parseCoins(coins(String(n))),String(n));
  }
  assert.equal(parseCoins('0.00003829'),'3829');
  assert.equal(parseCoins('1'),'100000000');
  for (const amount of [1,'-0','0','0.00000000','21000000.00000001','1.000000000','+1','01','1e-8','0.',' 1','1,000','1\n','１.００']) {
    assert.throws(()=>parseCoins(amount));
  }
});
test('团队快照须同名、同身份、同高度、同网络、双地址匹配，余额不可重复计入',()=>{
  assert.equal(checkTeam(wallet,state),wallet);
  for (const prop of [{mode:'isolated'},{connected:false},{network:'regtest'},{name:'测试卖家'},{height:-1},
    {height:height+1},{did:txId},{address:marketAddress},{marketAddress:address},
    {market:'0'},{ordinary:'-1'},{available:'123456790'},{reserved:'1.0'},{pending:'-1'},
    {pending:'2100000000000000'}]) assert.throws(()=>checkTeam({...wallet,...prop},state));
  for (const prop of [{team:false},{isolated:true},{height:height+1}]) {
    assert.throws(()=>checkTeam(wallet,{...state,chain:{...chain,...prop}}));
  }
});
test('流水确认数必须与高度一致，未知交易禁止重复展示或错误重播',()=>{
  const pending = {txId,amount:'1',height:null,confirmations:0};
  assert.doesNotThrow(()=>checkTeam({...wallet,history:[pending]},state));
  for (const prop of [{txId:'X'},{amount:'1.0'},{amount:'-0'},{amount:'+5'},{confirmations:1},{height:169}]) {
    assert.throws(()=>checkTeam({...wallet,history:[{...pending,...prop}]},state));
  }
  for (const unresolved of [[{txId,purpose:'send'}],[{txId:quoteId,purpose:'other'}],[{txId:'X',purpose:'lock'}]]) {
    assert.throws(()=>checkTeam({...wallet,unresolved},state));
  }
});
test('转账地址支持全大写，防止错网、混写、自己转自己和超支',()=>{
  for (const to of [other, otherMarket]) assert.deepEqual(transferRequest(wallet,to.toUpperCase(),'0.01'),{did,address:to,amount:'1000000'});
  for (const to of [address,marketAddress,other.toUpperCase().slice(0,10)+other.slice(10),other.slice(0,-1)]) {
    assert.throws(()=>transferRequest(wallet,to,'1'));
  }
  assert.equal(transferRequest(wallet,other,'0.00000001').amount,'1');
  assert.equal(transferRequest(wallet,other,'1.00000001').amount,'100000001');
  for (const input of ['1.23456790','0.000000001','1.000000010','1e-8']) {
    assert.throws(()=>transferRequest(wallet,other,input));
  }
});
test('确认使用原报价，地址、身份、金额、手续费、找零或总额有误时不能继续',()=>{
  const request = transferRequest(wallet,other,'0.01');
  const q = {address:other,amount:'1000000',fee:'3885',total:'1003885',change:'98996115',quoteId};
  const intent = checkTransfer(q,request,wallet);
  assert.deepEqual(intent,{...request,quoteId});
  assert(Object.isFrozen(intent));
  for (const field of [{address:address},{amount:'1000001'},{fee:'-1'},{total:'1003886'},{change:'123456789'},{quoteId:''}]) {
    assert.throws(()=>checkTransfer({...q,...field},request,wallet));
  }
  assert.throws(()=>checkTransfer(q,request,{...wallet,did:txId}));
});
test('原签名重交只接受原交易号，未明或冲突不误报成功',()=>{
  for (const status of ['confirmed','pending','unknown','conflict']) {
    assert.deepEqual(checkReceipt({txId,status},txId),{txId,status});
  }
  assert.throws(()=>checkReceipt({txId,status:'confirmed'},quoteId));
  assert.throws(()=>checkReceipt({txId,status:'ready'}));
});
test('试算总价与市场展示一致，表单仅显示测试币',()=>{
  assert.deepEqual(quote(parseCoins('0.01'),chain),{net:'1000000',total:'1150000'});
  assert.equal(money('1150000',chain),'0.0115 测试币');
  assert.equal(money('1'),'0.00000001 测试币');
  assert.doesNotMatch(coinHint('1'),/聪/);
  assert.match(walletIdentity(state),/本机授权账户 测试买家/);
  assert.equal(walletIdentity({...state,chain:null}),'');
  assert.equal(coinText(quote(parseCoins('0.01'),chain).total),money('1150000',chain));
  assert.match(dialog(state,'demand'),/测试币/);
  assert.doesNotMatch(dialog(state,'demand'),/聪/);
});
