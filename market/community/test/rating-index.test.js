import test from 'node:test';
import assert from 'node:assert/strict';
import { publicRating, ratingInfo } from '../src/reputation.js';
import { createCommunity } from '../src/community.js';
import { dialog } from '../src/dialogs.js';
import { profileLink, render } from '../src/views.js';

const fresh = () => ({
  firstHeight: 14, trades: 3, peers: 2, reviews: 3, reviewers: 2, counted: 2,
  reciprocal: 0, returned: 0, unknown: 0, weight100: 120, score100: 433,
});
function snapshot() {
  const identities = ['buyer', 'seller'].map(did => ({ did, status:'active', reputation:fresh() }));
  const listing = { id:'L', seller:'seller', fingerprint:'sha256:'+'a'.repeat(64), title:'数据集', summary:'测试',
    price:'100000', mode:'bundle', license:'use', delivery:'key' };
  const demand = { id:'D', buyer:'buyer', title:'数据需求', summary:'测试', budget:'100000', deliveries:['key'],
    expiresAt:Date.now()+60000 };
  return { did:'buyer', identities, assets:[], listings:[listing], trades:[], statements:[], demands:[demand],
    offers:[], reviews:[], canTransfer:true, chain:{
      height:158, team:true, minimum:'10000', maximum:'200000', lockFee:'50000', settleFee:'50000', commission:'0',
    } };
}

test('只公开整数统计，不透传签退资料、付款链接、附加对象及异常计分', async () => {
  const s = snapshot(), id = s.identities[0];
  Object.assign(id.reputation, { funding:'private', spender:'private', paymentPath:['private'] });
  const api = createCommunity({ snapshot: () => s, board:{ read: () => s } });
  const read = await api.read();
  assert.deepEqual(read.identities[0].reputation, fresh());
  assert.doesNotMatch(JSON.stringify(read), /private/);
  for (const patch of [{score100:'500'},{score100:501},{weight100:99},{weight100:201},{peers:1},
    {counted:1},{reviewers:3},{returned:4},{unknown:3,returned:1},{reviews:4},{firstHeight:159},
    {firstHeight:null},{firstHeight:0},{peers:{paymentPath:'private'}},{reciprocal:-1}]) {
    id.reputation = { ...fresh(), ...patch };
    assert.equal(publicRating(id,s.chain.height), undefined);
    assert.equal((await api.read()).identities[0].reputation, undefined);
    assert.match(profileLink(s,'buyer'), /历史待核/);
  }
});

test('双方广场、详情与访客均展示独立对手和登记高度，访客不依赖私有订单', () => {
  const s = snapshot();
  s.did = 'visitor';
  Object.assign(s.chain, {guest:true,plugin:true});
  for (const tab of ['plaza','demands']) {
    const html = render(s,{tab});
    assert.match(html,/首次活跃 #14 · 2 位交易对手/);
    assert.match(html,/4\.33/);
    assert.doesNotMatch(html,/新身份|金额加权/);
    if (tab === 'demands') assert.match(html,/截止/);
  }
  const html = dialog(s,'reputation','seller');
  for (const caption of ['距今 144 块','独立交易对手','短期回流信号','4.33 / 5','权重 1.20','连接钱包后可查看评价明细'])
    assert.ok(html.includes(caption),caption);
});

test('样本不足、历史待核和可能回流均保留交易入口，禁止退回原金额均分', () => {
  const s = snapshot(), r = s.identities[1].reputation;
  Object.assign(r,{score100:null,counted:1,weight100:100});
  for (const [change,label] of [
    [{},'样本较少'],[{firstHeight:15},'新身份'],[{firstHeight:null},'历史待核'],
    [{firstHeight:12,unknown:1},'历史待核'],[{unknown:0,returned:1},'可能回流'],[{returned:0,reciprocal:2},'可能回流'],
  ]) {
    Object.assign(r,change);
    assert.equal(ratingInfo(s,'seller').label,label);
    const html = dialog(s,'buy','L');
    assert.ok(html.includes(label));
    assert.match(html,/小额试单/);
    assert.match(html,/创建订单/);
    const detail = dialog(s,'reputation','seller');
    assert.match(detail,/暂不出分/);
    assert.doesNotMatch(detail,/金额加权/);
  }
  delete s.identities[1].reputation;
  assert.match(dialog(s,'reputation','seller'),/暂无可核实/);
});

test('广场和详情区分买卖信誉与商品星级，校验新用户初步评分及子项隐私', async () => {
  const s = snapshot();
  s.chain.plugin = true;
  const rating = score100 => ({ trades:1, peers:1, reviews:1, reviewers:1, counted:1,
    reciprocal:0, returned:0, unknown:0, weight100:20, matureCount:0, matureWeight100:0,
    provisional:true, score100, private:'private' });
  for (const i of s.identities) i.reputation = { ...rating(300), firstHeight:14,
    trades:2, reviews:2, buyer:rating(267), seller:rating(333) };
  s.listings[0].productRating = rating(283);
  const api = createCommunity({ snapshot:()=>s, board:{read:()=>s} });
  const view = await api.read();
  assert.doesNotMatch(JSON.stringify(view),/private/);
  const sale = render(view,{tab:'plaza'}), demand = render(view,{tab:'demands'});
  assert.match(sale,/商品初步评分.*2\.83.*1 位买家/);
  assert.match(sale,/卖家信誉 · 初步评分.*3\.33/);
  assert.doesNotMatch(sale,/2\.67|3\.00/);
  assert.match(demand,/买家信誉 · 初步评分.*2\.67/);
  assert.doesNotMatch(demand,/3\.33|2\.83|商品初步评分/);
  assert.match(dialog(view,'details','L'),/商品初步评分.*2\.83/);
  assert.match(dialog(view,'reputation','seller'),/卖家信誉.*3\.33.*买家信誉.*2\.67/s);
  for (const change of [{matureCount:2},{matureWeight100:1},{provisional:false},
    {weight100:100},{score100:'200'},{reviewers:2}]) {
    s.listings[0].productRating={ ...rating(300), ...change };
    s.identities[0].reputation.buyer = s.listings[0].productRating;
    assert.equal((await api.read()).listings[0].productRating, undefined);
    assert.equal((await api.read()).identities[0].reputation, undefined);
  }
});
