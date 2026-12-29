import test from 'node:test';
import assert from 'node:assert/strict';
import { render, fundingProgress } from '../src/views.js';
import { dialog } from '../src/dialogs.js';
import { setup } from '../src/assessment-view.js';
import { orderOf, pendingSales } from '../src/transfer.js';
import { paymentNotice } from '../src/transfer-dialog.js';

function fixture() {
  const listing = { id: 'L', title: '销售明细', summary: '测试记录', price: '1000000', seller: 's',
    mode: 'bundle', delivery: 'key', license: 'use', fingerprint: 'dataset-v1:' + 'a'.repeat(64) };
  return { did: 'b', identities: [{ did: 'b', name: '买家' }, { did: 's', name: '卖家' }],
    canTransfer: true, listings: [listing], assets: [{ ...listing, owner: 'b' }],
    demands: [], reviews: [], offers: [], statements: [],
    chain: { height: 120, minimum: '103827', maximum: '2000000', lockFee: '50000', settleFee: '50000', commission: '100000' },
    trades: [{ ...listing, id: 'T', listingId: 'L', buyer: 'b', network: 'xctest2', status: 'ordered',
      amount: listing.price, commission: '100000', sellerNet: '900000', lockFee: '50000', settleFee: '50000' }] };
}

test('各市场页展示当前 DID 和团队钱包可用余额，隔离链显示协议余额，访客仅显示连接入口', () => {
  const s = fixture();
  s.trades = [];
  const did = '12345678'+'a'.repeat(50)+'abcdef';
  for (const team of [true,false]) {
    Object.assign(s.chain, {plugin:true, team, isolated:!team, protocolBalance:'100000',
      walletAccount:team ? 'daily' : undefined, walletAvailable:team ? '10000000000' : undefined});
    for (const tab of ['plaza','demands','trades']) {
      const header = () => render(s, { tab }).split('</header>')[0];
      s.did = did;
      s.chain.guest = false;
      const signed = header();
      assert.ok(signed.includes('data-wallet-did title="'+did+'">DID 12345678…abcdef'));
      if (team) {
        assert.match(signed,/data-wallet-balance>可用 100 测试币/);
        assert.doesNotMatch(signed,/协议余额/);
      } else assert.match(signed,/协议余额 0\.001 测试币/);
      s.did = 'visitor';
      s.chain.guest = true;
      const guest = header();
      assert.match(guest,/连接钱包/);
      assert.doesNotMatch(guest,/data-wallet-did|12345678|data-wallet-balance|协议余额|可用 100/);
    }
  }
});

test('团队钱包区分未升级、同步中、待核对与确认可用为零', () => {
  const s = fixture();
  Object.assign(s.chain, {plugin:true, team:true, isolated:false, guest:false, protocolBalance:'0'});
  const header = () => render(s, {tab:'plaza'}).split('</header>')[0];
  assert.match(header(),/升级钱包查看余额/);
  Object.assign(s.chain,{walletAccount:'daily',walletAvailable:null});
  assert.match(header(),/余额同步中/);
  s.chain.balanceIssue = '连接失败';
  assert.match(header(),/余额待核对/);
  assert.doesNotMatch(header(),/协议余额|可用 0 测试币/);
  Object.assign(s.chain,{balanceIssue:'',walletAvailable:'0'});
  assert.match(header(),/可用 0 测试币/);
});

test('RC2 隔离链才可切换身份，发布、评估和需求展示支持的方式与金额下限', () => {
  const s = fixture();
  const header = () => render(s, { tab: 'trades' }, true);
  assert.match(header(), /xctest2 #120/);
  assert.doesNotMatch(header(), /本地演示|class="switch"/);
  s.chain.isolated = true;
  assert.match(header(), /切换测试身份/);
  for (const body of [setup(s, null), dialog(s, 'list'), dialog(s, 'demand')]) {
    assert.doesNotMatch(body, /按次付费|只给结果/);
    assert.match(body, /付款换钥匙/);
    assert.match(body, /0\.00103827 测试币/);
  }
  assert.doesNotMatch(dialog(s, 'review', 'T'), /提交评价/);
  for (const body of [dialog(s, 'list'), dialog(s, 'statement', 'L')]) {
    assert.match(body, /链上手续费.*0\.0005 测试币/);
  }
});

test('链下发布、编辑和撤销免挂单手续费，历史交易和已响应挂单不开放撤销', () => {
  const s = fixture();
  s.did = 's';
  s.assets[0].owner = 's';
  s.chain.offchainListings = true;
  s.listings[0].offchain = true;
  const page = () => render(s, { tab:'plaza' });
  assert.doesNotMatch(page(), /data-action="withdraw"/);
  assert.doesNotMatch(dialog(s, 'withdraw', 'L'), /确认撤销/);
  s.trades = [];
  s.offers = [{listingId:'L'}];
  assert.doesNotMatch(dialog(s, 'withdraw', 'L'), /确认撤销/);
  s.offers = [];
  assert.match(page(), /data-action="withdraw"/);
  assert.match(dialog(s, 'withdraw', 'L'), /确认撤销/);
  for (const html of [setup(s, null), dialog(s, 'list'), dialog(s, 'editListing', 'L')]) {
    assert.match(html, /立即生效/);
    assert.doesNotMatch(html, /链上手续费|等待确认/);
  }
  assert.match(dialog(s, 'details', 'L'), /链下签名/);
  assert.match(dialog(s, 'statement', 'L'), /链上手续费.*0\.0005 测试币/);
  s.did = 'b';
  assert.doesNotMatch(page(), /data-action="withdraw"/);
  assert.match(dialog(s, 'buy', 'L'), /成交条款摘要随备款交易上链/);
});

test('交易详情和对账仅在存在成交存证时展示摘要和交易号，备款等待确认不视为已锁款', () => {
  const s = fixture(), t = s.trades[0];
  const detail = () => dialog(s, 'trade', 'T');
  assert.doesNotMatch(detail(), /成交条款摘要|成交存证备款交易/);
  t.termsHash = 'a'.repeat(64);
  t.fundingPending = true;
  assert.match(detail(), /已提交普通备款 · 尚未存证或锁款/);
  assert.doesNotMatch(detail(), /成交存证备款交易/);
  t.termsTxId = 'b'.repeat(64);
  t.listing = { signature:'PRIVATE' };
  const card = render(s, { tab:'trades' });
  assert.match(card, /已提交成交存证备款 · 尚未锁款/);
  assert.match(card, /继续锁款/);
  const html = detail();
  assert.match(html, /成交条款摘要/);
  assert.match(html, /成交存证备款交易/);
  const record = JSON.parse(decodeURIComponent(html.match(/data:application\/json;charset=utf-8,([^"]+)/)[1]));
  assert.equal(record.termsHash, t.termsHash);
  assert.equal(record.termsTxId, t.termsTxId);
  assert.doesNotMatch(html, /PRIVATE/);
  s.did = t.seller;
  t.prepared = true;
  assert.match(render(s, {tab:'trades'}), /拒绝订单/);
  assert.equal(orderOf(s, t.id).role, 'seller');
  assert.deepEqual(pendingSales(s), []);
});

test('原备款上链才开放继续锁款，撤块、换单、取消或账户变化暂停', () => {
  const s = fixture(), t = s.trades[0], txId = 'a'.repeat(64);
  Object.assign(t,{fundingPending:true, termsTxId:txId, fundingHeight:0});
  const card = () => render(s,{tab:'trades'});
  assert.match(card(), /等待链上确认/);
  assert.match(card(), /查看备款进度/);
  assert.doesNotMatch(card(), /已确认 #|>继续锁款</);
  assert.equal(fundingProgress(t, txId).disabled,true);
  t.fundingHeight = 120;
  assert.match(card(), /备款已确认 #120/);
  assert.match(card(), />继续锁款</);
  assert.equal(fundingProgress(t, txId).disabled,false);
  assert.match(fundingProgress(t, txId).text,/#120/);
  for (const invalid of [null, ...[{status:'failed'}, {status:'locked'}, {accountNotice:'换钥'},
    {fundingPending:false}, {termsTxId:'b'.repeat(64)}, {fundingHeight:0}, {fundingHeight:undefined},
    {fundingHeight:'120'}].map(x=>({...t,...x}))])
    assert.equal(fundingProgress(invalid, txId).disabled,true);
});

test('备款待确认仅提示在原单继续，不能冒充退款、锁款或成交', () => {
  const txId = 'a'.repeat(64);
  const receipt = {status:'fundingPending',txId};
  const notice = paymentNotice(receipt, false);
  assert.match(notice,/原订单继续锁款/);
  assert.doesNotMatch(notice,/已提交锁款|已锁款|货款已结清/);
  assert.throws(()=>paymentNotice(receipt,true),/状态未知/);
  assert.throws(()=>paymentNotice({...receipt,txId:' '},false),/状态未知/);
  assert.throws(()=>paymentNotice({...receipt,status:['locked']},false),/状态未知/);
  assert.match(paymentNotice({status:'pending',txId}, false), /已提交锁款/);
  assert.match(paymentNotice({status:'refunded',txId}, true), /本金已退回/);
});

test('只有卖家有多笔可发送订单时展示批量入口，收到回执后本单不再重复发送', () => {
  const s = fixture(), [first] = s.trades;
  s.did = 's';
  const page = () => render(s, { tab: 'trades' });
  const button = /data-action="batch-transfer"/;
  assert.doesNotMatch(page(), button);
  const second = { ...first, id: 'T2', buyer: 'b2' };
  s.trades.push(second);
  assert.match(page(), button);
  assert.deepEqual(pendingSales(s).map(o => o.trade.id), ['T', 'T2']);
  assert.doesNotMatch(render({ ...s, did: 'b' }, { tab: 'trades' }), button);
  assert.doesNotMatch(render({ ...s, canTransfer: false }, { tab: 'trades' }), button);
  second.prepared = true;
  assert.match(page(), /已发送，等待买家确认锁款/);
  assert.doesNotMatch(page(), button);
  assert.doesNotMatch(page(), /data-action="transfer" data-id="T2"/);
  assert.throws(() => orderOf(s, 'T2'), /已发送/);
  assert.equal(orderOf({ ...s, did: 'b2' }, 'T2').role, 'buyer');
});

test('批量发送排除不属于卖家的订单、非待发送状态及挂单或分账不匹配的订单', () => {
  const s = fixture(), [t] = s.trades;
  s.did = 's';
  const invalid = ['confirmed','locked','refunded','refundable','pending','expired','detached','failed']
    .map(status => ({ status }));
  invalid.push({ delivered: true }, { network: 'demo' }, { seller: 'other' }, { buyer: 's' },
    { delivery: 'result' }, { amount: '9' }, { sellerNet: '8' }, { lockFee: undefined },
    { listingId: 'unknown' }, { fingerprint: 'sha256:' + 'f'.repeat(64) });
  s.trades.push(...invalid.map((patch, i) => ({ ...t, id: String(i), ...patch })));
  assert.deepEqual(pendingSales(s).map(o => o.trade.id), ['T']);
});

test('RC2 下单前展示两次费用、领取及退款窗口，拒绝过小报价及代理签字', () => {
  const s = fixture();
  const confirm = () => dialog(s, 'buy', 'L');
  for (const expected of ['创建订单', '不扣款', '0.009 测试币', '0.001 测试币', '0.011 测试币', '第 6 至 36 块', '第 37 块']) {
    assert.ok(confirm().includes(expected));
  }
  s.identities[0].ownerDid = 'owner';
  assert.doesNotMatch(confirm(), /创建订单/);
  delete s.identities[0].ownerDid;
  s.listings[0].price = '78';
  assert.match(confirm(), /暂不可购买/);
  assert.doesNotMatch(confirm(), /创建订单/);
});

test('RC2 资金与文件分别展示，有效领取后买家可先评，签收后双方可评，撤块只保留下载', () => {
  const s = fixture(), t = s.trades[0];
  const card = (did = 'b') => render({ ...s, did }, { tab: 'trades' });
  assert.match(card(), /接收数据/);
  assert.match(card('s'), /发送数据/);
  for (const [state, message] of Object.entries({ pending: '锁款待确认', locked: '已锁款', claimPending: '领取待确认',
    refundPending: '退款待确认', refunded: '本金已退回', detached: '已撤块', unknown: '待核实', failed: '已取消' })) {
    t.status = state;
    assert.ok(card().includes(message));
    assert.doesNotMatch(card() + card('s'), /data-action="(transfer|review)"/);
  }
  t.status = 'expired';
  assert.match(card(), /重新锁款/);
  t.status = 'refundable';
  assert.match(card(), /data-action="transfer"[^>]*>申请退款/);
  assert.doesNotMatch(card('s'), /data-action="transfer"/);
  t.status = 'confirmed';
  assert.doesNotMatch(card(), /核验原件|评价对方|货款已结清/);
  Object.assign(t, { txId: '1'.repeat(64), height: 112, blockHash: '2'.repeat(64), index: 3,
    lockTxId: '3'.repeat(64), lockHeight: 106, lockBlockHash: '4'.repeat(64), lockIndex: 1,
    settlement: 'claimed', firstClaim: 112, lastClaim: 142, firstRefund: 143 });
  assert.match(card(), /货款已结清 · 原件未核验/);
  assert.match(card(), /核验原件/);
  t.delivered = false;
  assert.match(card(), /未签收评价/);
  assert.doesNotMatch(card('s'), /data-action="review"/);
  t.delivered = true;
  assert.match(card(), /评价对方/);
  assert.match(card('s'), /评价对方/);
  assert.match(dialog(s, 'review', 'T'), /链上手续费.*0\.0005 测试币/);
  const details = dialog(s, 'trade', 'T');
  for (const value of [t.lockTxId, t.txId, t.lockBlockHash, t.blockHash, '112 至 142', '143', '112 / 3']) {
    assert.ok(details.includes(value));
  }
  t.status = 'detached';
  assert.match(card(), /原件已核验/);
  assert.match(card(), /下载数据/);
  assert.doesNotMatch(card(), /评价对方/);
});

test('原权限独立于当前身份，分别展示退款四项、剩余区块与离线钱包入口', () => {
  const s = fixture(), [t] = s.trades;
  Object.assign(s.chain, { identityStatus: 'conflict', identityNotice: '身份冲突' });
  Object.assign(t, { status: 'locked', lockTxId: '1'.repeat(64), lockHeight: 110, firstClaim: 116,
    lastClaim: 146, firstRefund: 147, fundingFee: '50000', maxTotal: '1150000',
    permissions: { claimant: '<A>', refundSigner: 'B', refundDestination: 'C', refundController: 'D' } });
  const detail = () => dialog(s, 'trade', t.id);
  const page = () => render(s, { tab: 'trades' });
  for (const expected of ['领取方', '&lt;A&gt;', '退款签字方', '退款原址', '原址控制人', '0.0115 测试币',
    '距离领取截止还有 26 个区块', '保存退款凭据']) assert.ok(detail().includes(expected), expected);
  assert.doesNotMatch(dialog({ ...s, did: 's' }, 'trade', t.id), /保存退款凭据/);
  t.status = 'refundable';
  assert.match(page(), /申请退款<\/button>/);
  t.refundNotice = '当前钱包无原签退权限';
  assert.doesNotMatch(page(), /申请退款<\/button>/);
  assert.match(detail(), /当前钱包无原签退权限/);
  assert.match(detail(), /保存退款凭据/);
});

test('撤块退款保留原领取与开包风险，不将反馈当成签收或评价', () => {
  const s = fixture(), [t] = s.trades;
  const previous = { height: 117, txId: 'a'.repeat(64), blockHash: 'b'.repeat(64), lockTxId: 'c'.repeat(64), secret: '不导出' };
  Object.assign(t, { status: 'refunded', disclosureRisk: true, issueReported: true, claimHistory: [previous] });
  for (const did of ['b', 's']) {
    s.did = did;
    const details = dialog(s, 'trade', t.id), card = render(s, { tab: 'trades' });
    for (const body of [details, card]) {
      assert.match(body, /签收未确认/);
      assert.match(body, /无法收回已取得的明文/);
      assert.match(body, /反馈无法打开/);
      assert.doesNotMatch(decodeURIComponent(body), /原件未核验|评价对方|不导出|secret/);
    }
    assert.ok(details.includes(previous.txId) && details.includes(previous.blockHash));
    assert.equal(details.includes('核验本机副本'), did === 'b');
    assert.doesNotMatch(details, /保存退款凭据/);
  }
});
