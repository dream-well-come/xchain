import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkWallet, quote, orderRows } from '../src/wallet-model.js';
import { coins, coinText, parseCoins } from '../src/coins.js';

const chain = { isolated:true, height:115, minimum:'3827', maximum:'4900000000', commission:'0', lockFee:'50000',settleFee:'50000',fundingFee:'0' };
const did = '1'.repeat(64);
const wallet = {mode:'isolated',height:115,did,address:'xctesttwo:'+'a'.repeat(61),available:'1',reserved:'0'};
const state = {did,chain,identities:[{did}],listings:[],trades:[]};
const trade = { network:'xctest2', id:'O', buyer:did, seller:'seller', amount:'11000',status:'ordered' };
test('钱包只显示测试币，不舍入最小单位或最大总额', () => {
  for (const [raw,expected] of [['0','0'],['1','0.00000001'],['1000000','0.01'],['123456789','1.23456789'],['2100000000000000','21000000']]) assert.equal(coins(raw),expected);
  assert.equal(coinText('2100000000000000'),'21000000 测试币');
});
test('非规范金额不得作为余额或预留展示', () => {
  assert.throws(()=>checkWallet({...wallet,reserved:'2100000000000000'},state));
  for (const v of [0,-1,'+1','-1','00','1e3','0.1',' ','','99999999999999999',null]) {
    assert.throws(()=>coins(v));
    assert.throws(()=>checkWallet({...wallet,reserved:v},state));
  }
});
test('试算校验标价上下界，每笔费用只计一次', () => {
  assert.deepEqual(quote('3827',chain),{total:'103827',net:'3827'});
  assert.deepEqual(quote('4900000000',chain),{total:'4900100000',net:'4900000000'});
  for(const n of ['3826','4900000001','0','001','1.0','1e4']) assert.throws(()=>quote(n,chain));
});
test('费用试算使用测试币输入，协议保持整数字符串，九位小数不能截断', () => {
  const estimate = input => quote(parseCoins(input),chain);
  assert.deepEqual(estimate('0.00003827'),{total:'103827',net:'3827'});
  assert.deepEqual(estimate('49'),{total:'4900100000',net:'4900000000'});
  assert.equal(coinText(estimate('1.00000001').total),'1.00100001 测试币');
  for(const input of ['0','0.00003826','49.00000001','0.000038271','1.234567890','1e-2','+1','01','0.1.0']) {
    assert.throws(()=>estimate(input));
  }
});
test('佣金从卖家收入扣除，备款费计入买家支出', () => {
  assert.deepEqual(quote('1000000',{...chain,commission:'100000',fundingFee:'3'}),{total:'1100003',net:'900000'});
});
test('超出协议上限 0.00000001 测试币、费用未知、非隔离环境无法试算', () => {
  const price='2099999999900000';
  assert.equal(quote(price,{...chain,maximum:price}).total,'2100000000000000');
  for(const fundingFee of ['1',null,undefined,'-1']) assert.throws(()=>quote(price,{...chain,maximum:price,fundingFee}));
  assert.throws(()=>quote('10000',{...chain,isolated:false}));
});
test('拒绝串号和不在身份列表内的快照', () => {
  assert.equal(checkWallet(wallet,state,did),wallet);
  assert.throws(()=>checkWallet(wallet,state,'abc'));
  assert.throws(()=>checkWallet(wallet,{...state,did:'abc'}));
  assert.throws(()=>checkWallet(wallet,{...state,identities:[]}));
});
test('不同区块或不同网络的数据不合并', () => {
  for(const overrides of [{height:114},{height:-1},{mode:'demo'},{mode:'xctest2'},{address:'test'}]) {
    assert.throws(()=>checkWallet({...wallet,...overrides},state));
  }
  assert.throws(()=>checkWallet(wallet,{...state,chain:{...chain,isolated:false}}));
});
test('钱包不展示无关公开成交、占位记录和演示订单', () => {
  const trades=[{...trade,buyer:'other'},{...trade,id:''},{...trade,network:null},{...trade,seller:did},{...trade,amount:'-2'}];
  assert.deepEqual(orderRows({...state,trades},'all'),[]);
});
test('钱包买卖筛选方向、金额和原挂单标题一致', () => {
  const s={...state,trades:[{...trade,listingId:'L'},{...trade,id:'P',buyer:'B',seller:did}],listings:[{id:'L',title:'记录'}]};
  assert.deepEqual(orderRows(s,'buy'),[{title:'记录',kind:'buy',amount:'11000',status:'待付款'}]);
  assert.deepEqual(orderRows(s,'sell'),[{title:'历史挂单',kind:'sell',amount:'11000',status:'待付款'}]);
  assert.equal(orderRows(s,'all').length,2);
});
test('双方钱包区分普通备款、存证备款和锁款，取消后不再提示等待付款', () => {
  const order = {...trade, fundingPending:true};
  const termsTxId = 'a'.repeat(64);
  for (const viewer of [trade.buyer, trade.seller]) {
    const label = fields => orderRows({...state, did:viewer, trades:[{...order, ...fields}]}, 'all')[0].status;
    assert.equal(label({}), '普通备款已提交 · 尚未锁款');
    assert.equal(label({termsTxId}), '存证备款已提交 · 尚未锁款');
    assert.equal(label({termsTxId, status:'pending'}), '锁款待确认');
    assert.equal(label({termsTxId, status:'locked'}), '已锁款');
    assert.equal(label({termsTxId, status:'failed'}), '已取消');
  }
});
test('没有结算证据不宣称收款或退款，撤块后独立标注', () => {
  for (const status of ['confirmed','refunded','unknown']) assert.equal(orderRows({...state,trades:[{...trade,status}]},'all')[0].status,'待核实');
  assert.equal(orderRows({...state,trades:[{...trade,status:'detached'}]},'all')[0].status,'已撤块');
});
