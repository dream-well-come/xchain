import test from 'node:test';
import assert from 'node:assert/strict';
import { createCommunity } from '../src/community.js';
import { dialog } from '../src/dialogs.js';
import { render } from '../src/views.js';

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

test('钱包插件的评价、回复、声明都提示本机签名保存，隐藏费用和备款，其他链上模式保留原提示', () => {
  const s = fixture();
  for (const [type, id] of [['review','T'],['reply',reviewId],['statement','L']]) {
    const form = dialog(s, type, id);
    assert.match(form, /钱包确认签名.*本机社区.*链下记录.*不扣除测试币/);
    assert.doesNotMatch(form, /链上手续费|备款|公开评价|公开回复|公开声明/);
    const classic = dialog({ ...s, chain:{ ...s.chain, plugin:false } }, type, id);
    assert.match(classic, /链上手续费.*0\.0005 测试币/);
    assert.match(classic, /备款.*0\.0004 测试币/);
    assert.doesNotMatch(classic, /本机社区|不扣除测试币/);
  }
  s.trades[0].delivered = false;
  assert.doesNotMatch(dialog(s,'review','T') + dialog(s,'reply',reviewId), /确认签名|提交评价|提交回复/);
});

test('本机签名记录仅接受已保存的编号，未签名、错误编号及混用交易号均不算成功', async () => {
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

test('交易、信誉明细与挂单详情区分本机记录及历史链上记录，回复标识与评价标识独立', async () => {
  const s = fixture();
  Object.assign(s.reviews[0], { reply:'感谢<反馈>', replyId, replyOffchain:true, signature:'private' });
  s.statements.push({ id:recordId, author:actor, fingerprint:s.listings[0].fingerprint, offchain:true,
    text:'本机<来源>', secret:'private' });
  const read = await api(s).read();
  assert.doesNotMatch(JSON.stringify(read), /private/);
  assert.equal(read.reviews[0].replyId, replyId);
  const details = dialog(read, 'details', 'L');
  assert.match(details, /本机链下记录.*本机&lt;来源&gt;/);
  assert.ok(details.includes(recordId));
  for (const local of [false,true]) {
    s.reviews[0].offchain = local;
    const state = await api(s).read();
    for (const html of [dialog(state, 'reputation', actor), render(state, { tab:'trades' })]) {
      assert.equal(html.match(/本机链下记录/g).length, local ? 2 : 1);
      assert.ok(html.includes(replyId));
      assert.equal(html.includes(reviewId), local);
      assert.match(html, /感谢&lt;反馈&gt;/);
      assert.doesNotMatch(html, /公开回复/);
    }
  }
});
