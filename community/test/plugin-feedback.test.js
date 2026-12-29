import test from 'node:test';
import assert from 'node:assert/strict';
import { createCommunity } from '../src/community.js';
import { dialog } from '../src/dialogs.js';
import { render } from '../src/views.js';
import { reputation } from '../src/reputation.js';

const actor = 'buyer', seller = 'seller', recordId = 'a'.repeat(64);
const reviewId = 'b'.repeat(64), replyId = 'c'.repeat(64);
const actions = [
  { type:'review', tradeId:'T', score:5, actor, text:'交易顺利' },
  { type:'reply', reviewId, actor, text:'感谢反馈' },
  { type:'statement', listingId:'L', actor, text:'资料来源' },
];
function fixture() {
  const listing = { id:'L', seller, fingerprint:'sha256:' + 'f'.repeat(64), title:'月度销量',
    summary:'统计数据', price:'1000000', mode:'bundle', license:'use', delivery:'key' };
  const trade = { id:'T', listingId:'L', seller, buyer:actor, network:'xctest2', status:'confirmed',
    delivered:true, settlement:'claimed', txId:'1'.repeat(64), height:112, index:3, blockHash:'2'.repeat(64),
    lockTxId:'3'.repeat(64), lockHeight:106, lockIndex:1, lockBlockHash:'4'.repeat(64), amount:listing.price };
  return { did:actor, chain:{ plugin:true, protocolBalance:'1000000', team:true, height:112, lockFee:'50000', fundingFee:'40000', minimum:'1000' },
    identities:[{did:actor},{did:seller}], assets:[], listings:[listing], trades:[trade], statements:[],
    reviews:[{ id:reviewId, author:seller, tradeId:'T', text:'快速签收', score:5 }], demands:[], offers:[] };
}

const api = (state, receipt) => createCommunity({
  snapshot:() => state, board:{ read:() => ({ demands:[], offers:[] }) }, submit:() => receipt,
});

test('钱包插件的评价、回复、声明都提示社区链下保存，隐藏费用和备款，其他链上模式保留原提示', () => {
  const s = fixture();
  for (const [type, id] of [['review','T'],['reply',reviewId],['statement','L']]) {
    const form = dialog(s, type, id);
    assert.match(form, /钱包确认签名.*由社区保存.*链下记录.*不扣除测试币/);
    assert.doesNotMatch(form, /链上手续费|备款|公开评价|公开回复|公开声明/);
    const classic = dialog({ ...s, chain:{ ...s.chain, plugin:false } }, type, id);
    assert.match(classic, /链上手续费.*0\.0005 测试币/);
    assert.match(classic, /备款.*0\.0004 测试币/);
    assert.doesNotMatch(classic, /由社区保存|不扣除测试币/);
  }
  s.trades[0].delivered = false;
  assert.match(dialog(s,'review','T'), /评价时未签收/);
  assert.match(dialog(s,'reply',reviewId), /暂不可回复/);
  assert.doesNotMatch(render(s,{tab:'trades'}), /快速签收/);
  s.reviews[0].unaccepted = true;
  assert.match(dialog(s,'reply',reviewId), /提交回复/);
});

test('未签收记录必须有真实标记，错误标记不显示、不计入历史、不能回复', async () => {
  const s = fixture(), review = s.reviews[0];
  const service = api(s, {status:'saved',recordId});
  const score = () => reputation(actor,s.trades,s.reviews).score;
  for (const delivered of [false,true]) {
    s.trades[0].delivered = delivered;
    for (const value of [undefined,false,null,1,'true',true]) {
      if (value === undefined) delete review.unaccepted;
      else review.unaccepted = value;
      const valid = value === true || (delivered && value === undefined);
      assert.equal(score(),valid ? 5 : 0);
      assert.equal(render(s,{tab:'trades'}).includes('快速签收'),valid);
      assert.equal(dialog(s,'reply',reviewId).includes('提交回复'),valid);
      if (!valid) await assert.rejects(service.execute(actions[1]),/被评方可以回复/);
    }
  }
});

test('有效领取未签收时仅买家可先评，签收不擦除原标记，双盲到期及撤块不再开放', async () => {
  const s = fixture(), t = s.trades[0];
  s.reviews = [];
  t.delivered = false;
  const sale = {...actions[0],actor:seller};
  let sent;
  const service = createCommunity({snapshot:()=>s,board:{read:()=>s},
    submit(record) { sent = record; return {status:'saved',recordId}; }});
  s.did = seller;
  await assert.rejects(service.execute(sale), /买家发起/);
  s.did = actor;
  assert.match(render(s,{tab:'trades'}), /未签收评价/);
  await service.execute({...actions[0],text:'无法解密',score:1,productScore:1,unaccepted:false});
  assert.equal(sent.unaccepted,true);
  assert.equal(sent.productScore,1);
  assert.equal(t.delivered,false);
  s.reviews.push({...sent,id:reviewId});
  await assert.rejects(service.execute(actions[0]), /已评价/);
  s.did = seller;
  t.reviewUntil = Date.now()+600000;
  await service.execute(sale);
  assert.equal(sent.unaccepted,true);
  t.reviewClosed = true;
  await assert.rejects(service.execute(sale), /互评期已结束/);
  await service.execute({...actions[1],actor:seller});
  t.delivered = true;
  const view = await service.read();
  assert.match(render(view,{tab:'trades'}),/评价时未签收/);
  assert.match(dialog(view,'reputation',seller),/评价时未签收/);
  t.status = 'detached';
  await assert.rejects(service.execute(sale),/已确认/);
  assert.doesNotMatch(render(s,{tab:'trades'}),/无法解密|未签收评价|评价对方/);
});

test('社区签名记录仅接受已保存的编号，未签名、错误编号及混用交易号均不算成功', async () => {
  const s = fixture();
  for (const action of actions) {
    const expected = { status:'saved', recordId };
    assert.deepEqual(await api(s, { ...expected, privateKey:'private' }).execute(action), expected);
    for (const invalid of [undefined, { status:'saved' }, { ...expected, recordId:'<id>' },
      { ...expected, txId:recordId }, { status:'confirmed', txId:recordId }]) {
      await assert.rejects(api(s, invalid).execute(action), /链下记录凭证无效/);
    }
  }
  s.chain.plugin = false;
  await assert.rejects(api(s, { status:'saved', recordId }).execute(actions[0]), /提交状态未知/);
  const classic = { status:'confirmed', txId:recordId };
  assert.deepEqual(await api(s, classic).execute(actions[0]), classic);
});

test('交易、信誉明细与挂单详情区分社区记录及历史链上记录，回复标识与评价标识独立', async () => {
  const s = fixture();
  Object.assign(s.reviews[0], { reply:'感谢<反馈>', replyId, replyOffchain:true, signature:'private' });
  s.statements.push({ id:recordId, author:actor, fingerprint:s.listings[0].fingerprint, offchain:true,
    text:'本机<来源>', secret:'private' });
  const read = await api(s).read();
  assert.doesNotMatch(JSON.stringify(read), /private/);
  assert.equal(read.reviews[0].replyId, replyId);
  const details = dialog(read, 'details', 'L');
  assert.match(details, /社区链下记录.*本机&lt;来源&gt;/);
  assert.ok(details.includes(recordId));
  for (const local of [false,true]) {
    s.reviews[0].offchain = local;
    const state = await api(s).read();
    for (const html of [dialog(state, 'reputation', actor), render(state, { tab:'trades' })]) {
      assert.equal(html.match(/社区链下记录/g).length, local ? 2 : 1);
      assert.ok(html.includes(replyId));
      assert.equal(html.includes(reviewId), local);
      assert.match(html, /感谢&lt;反馈&gt;/);
      assert.doesNotMatch(html, /公开回复/);
    }
  }
});

test('双盲期只给本人显示首评，不通过信誉、回复、访客或其他人的订单泄露', async () => {
  const s = fixture(), deadline = Date.now() + 86400000;
  s.trades[0].reviewUntil = deadline;
  Object.assign(s.reviews[0], { pendingUntil:deadline, text:'等待揭晓的内容', offchain:true });
  for (const who of [actor, 'other', 'visitor', seller]) {
    s.did = who;
    s.chain.guest = who === 'visitor';
    const view = await api(s).read();
    assert.equal(view.reviews.length, who === seller ? 1 : 0);
    assert.equal(view.trades[0].reviewUntil, [actor,seller].includes(who) ? deadline : undefined);
    if (who !== seller) assert.doesNotMatch(JSON.stringify(view), /等待揭晓的内容/);
    assert.doesNotMatch(dialog(view,'reputation',actor), /等待揭晓的内容/);
    if (who === seller) {
      const card = render(view,{tab:'trades'});
      assert.match(card, /待揭晓 · 仅自己可见/);
      assert.doesNotMatch(card, /评价对方|回复评价/);
    }
    if (who === actor) {
      const form = dialog(view,'review','T');
      assert.match(form,/双盲互评 · 请在/);
      assert.match(render(view,{tab:'trades'}),/对方已评价/);
      assert.doesNotMatch(dialog(view,'reply',reviewId),/提交回复/);
      await assert.rejects(api(s).execute(actions[1]),/记录不存在/);
    }
  }
});

test('买家可选商品质量，签名请求仅含受支持字段，卖家只能评价履约', async () => {
  const s = fixture();
  s.reviews = [];
  let sent;
  const service = createCommunity({snapshot:() => s, board:{read:() => s},
    submit(record) { sent = record; return {status:'saved',recordId}; }});
  assert.match(dialog(s,'review','T'),/首评 7 天后公开.*卖家服务.*商品质量（选填）/s);
  await service.execute({ ...actions[0], productScore:1, target:'other', pendingUntil:1 });
  assert.deepEqual(sent,{type:'review', author:actor, tradeId:'T', score:5, productScore:1, text:'交易顺利'});
  for (const bad of [false,0,6,2.5,'4',null,{}])
    await assert.rejects(service.execute({...actions[0],productScore:bad}),/商品评分/);
  await service.execute(actions[0]);
  assert.ok(!Object.hasOwn(sent,'productScore'));
  s.did = seller;
  assert.match(dialog(s,'review','T'),/买家履约/);
  assert.doesNotMatch(dialog(s,'review','T'),/商品质量/);
  await assert.rejects(service.execute({...actions[0],actor:seller,productScore:5}),/仅使用钱包签名的买家/);
});

test('过期单评可回复但不允许补评，旧公开记录不自动进入双盲', async () => {
  const s = fixture();
  assert.doesNotMatch(dialog(s,'review','T'),/双盲/);
  Object.assign(s.trades[0],{reviewUntil:Date.now()-1000,reviewClosed:true});
  const view = await api(s).read();
  const html = render(view,{tab:'trades'});
  assert.match(html,/互评期已结束/);
  assert.match(html,/回复评价/);
  assert.doesNotMatch(html,/评价对方/);
  assert.doesNotMatch(dialog(view,'review','T'),/提交评价/);
  await assert.rejects(api(s).execute(actions[0]), /互评期已结束/);
  s.chain.guest = true;
  assert.equal((await api(s).read()).reviews.length,0);
});
