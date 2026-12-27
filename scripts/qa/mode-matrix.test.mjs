// 只用 Node 和内存 SQLite。RC2 是社区前端的策略快照，不会签名、广播或连接节点。
// 从统一包根目录执行 node --test --test-reporter=spec scripts/qa/mode-matrix.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createDemo } from '../../market/community/demo/adapter.js';
import { createBoard } from '../../market/community/src/board.js';
import { buyerTotal, createCommunity, fits, prepare, responsesFor } from '../../market/community/src/community.js';
import { setup } from '../../market/community/src/assessment-view.js';
import { dialog } from '../../market/community/src/dialogs.js';
import { mindPackDraft } from '../../market/community/src/handoff.js';
import { render } from '../../market/community/src/views.js';

// 期望值独立于前端枚举，以发现接口或呈现误删模式的情况。
const modes = { bundle: '整包买断', perUse: '按次付费' };
const licenses = { use: '下载使用', train: '用于训练', resell: '转售' };
const destinations = {
  sha256: ['key', 'result'], 'dataset-v1': ['key', 'result'],
  'stream-v1': ['key', 'result'], 'link-v1': ['link'],
};
const hosts = ['Demo', 'RC2快照'];
const price = '1000000';
const marketCap = 2100000000000000n; // xchain/04-sdk-python/xchain/transaction.py MAX_MONEY
const policy = { minimum:'3827', maximum:'4900000000', commission:'0', lockFee:'50000',
  settleFee:'50000', fundingFee:'0', height:110, isolated:true };
const day = 86400000;
function fixture(host, { kind = 'sha256', mode = 'bundle', delivery = 'key', license = 'use', value = price } = {}) {
  const asset = { owner:'S', level:'processed', fingerprint:kind + ':' + 'a'.repeat(64),
    title:'公开商品', summary:'商品摘要', tags:[] };
  const listing = { ...asset, id:'L', seller:'S', mode, license, delivery, price:value };
  const demand = { id:'D', buyer:'B', license, budget:value, deliveries:[delivery],
    title:'公开需求', summary:'需求说明', expiresAt:Date.now() + day };
  const s = { did:'S', identities:[{ did:'S', name:'卖家' }, { did:'B', name:'买家' }],
    chain: host === 'RC2快照' ? { ...policy } : undefined, assets:[asset], listings:[listing],
    demands:[demand], offers:[], trades:[], reviews:[], statements:[], canSaveAsset:true, canTransfer:true, workspace:true };
  const list = { ...listing, actor:'S', type:'list' };
  const edit = { ...list, listingId:'L', type:'editListing', title:'修改标题' };
  const buy = { type:'buy', actor:'B', listingId:'L', price:value, analysis:'请统计总数' };
  const offer = { type:'offer', actor:'S', listingId:'L', demandId:'D', price:value };
  return { s, b:{ ...s, did:'B' }, listing, demand, list, edit, buy, offer };
}

function options(html, name) {
  const section = html.match(new RegExp('<select name="' + name + '"[^>]*>(.*?)</select>', 's'));
  assert.ok(section, '缺少 ' + name + ' 选择框');
  return [...section[1].matchAll(/<option value="([^"]+)"[^>]*>([^<]+)<\/option>/g)]
    .map(([, value, label]) => [value, label]);
}

function verifySelectors(html, chain, kind) {
  assert.deepEqual(options(html, 'mode'), chain ? [['bundle', '整包买断']] : Object.entries(modes));
  assert.deepEqual(options(html, 'license'), Object.entries(licenses));
  if (kind) assert.deepEqual(options(html, 'delivery').map(([value]) => value), destinations[kind]);
}

function verifyTerms(record, listing) {
  for (const key of ['fingerprint','mode','license','delivery','seller']) {
    assert.equal(record[key], listing[key], key);
  }
  assert.equal(record.amount ?? record.price, listing.price);
}

// 挂单和响应按快照的真实交易条件复核。构造非法历史条目，确保不能绕过发布直接下单。
for (const host of hosts) for (const mode in modes) for (const license in licenses)
for (const kind in destinations) for (const delivery of ['key','result','link']) {
  const unsupported = host === 'RC2快照' && mode === 'perUse';
  const allowed = !unsupported && destinations[kind].includes(delivery);
  test(['矩阵', host, mode, license, kind, delivery, allowed ? '允许' : '拒绝'].join(' '), () => {
    const { s, b, listing, demand, list, edit, buy, offer } = fixture(host, { kind, mode, license, delivery });
    const editing = dialog(s, 'editListing', 'L');
    verifySelectors(setup(s, null), s.chain);
    verifySelectors(dialog(s, 'list', '', '', null, { asset:s.assets[0] }), s.chain, kind);
    verifySelectors(editing, s.chain, kind);
    assert.equal(fits(demand, listing, s.chain), allowed);
    const order = dialog(b, 'buy', 'L');
    if (!allowed) {
      const error = unsupported ? /整包交易|不支持此交易方式/ : /交易条件/;
      for (const cmd of [list, edit, offer, buy]) {
        assert.throws(() => prepare(cmd === buy ? b : s, cmd), error, cmd.type);
      }
      s.offers.push({ seller:'S', demandId:'D', listingId:'L' });
      assert.deepEqual(responsesFor(b, demand), []);
      assert.doesNotMatch(dialog(b, 'respond', 'D'), /查看并交易/);
      if (unsupported) {
        assert.match(order, /仅支持整包/);
        assert.doesNotMatch(order, /创建订单/);
      }
      return;
    }
    assert.ok(editing.includes('<option value="' + mode + '" selected>' + modes[mode]));
    verifyTerms(prepare(s, list).record, listing);
    const updated = prepare(s, edit).record;
    verifyTerms(updated, listing);
    assert.equal(updated.replaces, listing.id);
    assert.ok(render(b, { tab:'plaza' }).includes(modes[mode]));
    assert.ok(order.includes(licenses[license] + ' · ' + modes[mode]));
    assert.match(order, s.chain ? /创建订单/ : /确认交易 · /);
    assert.equal(order.includes('name="analysis"'), delivery === 'result');
    const injected = { ...buy, mode:'other', license:'other', delivery:'other', amount:'1', seller:'X' };
    const direct = prepare(b, injected);
    verifyTerms(direct.record, listing);
    assert.equal(direct.context.analysis, delivery === 'result' ? buy.analysis : undefined);
    assert.throws(() => prepare(b, { ...buy, demandId:'D' }), /有效报价/);
    s.offers.push(prepare(s, offer).post);
    assert.deepEqual(responsesFor(b, demand), [listing]);
    assert.match(dialog(b, 'respond', 'D'), /查看并交易/);
    const fromDemand = prepare(b, { ...buy, demandId:'D' });
    verifyTerms(fromDemand.record, listing);
    assert.equal(fromDemand.context.demandId, 'D');
    assert.throws(() => prepare(s, offer), /已提交过/);
    assert.throws(() => prepare(s, edit), /不能修改/);
  });
}

// MindPack 草稿当前只允许整包原件，和普通市场发布是独立入口。
for (const host of hosts) for (const mode in modes) for (const license in licenses)
for (const delivery of ['key','result','link']) {
  const allowed = mode === 'bundle' && delivery === 'key';
  test(['交接',host, mode,license,delivery,allowed ? '允许' : '拒绝'].join(' '), async () => {
    const { s } = fixture(host);
    const data = { asset:{ title:'测试包', summary:'公开摘要' }, listDraft:{ mode,license,delivery,price },
      members:[new File(['{}'], 'manifest.json'),new File(['test'], 'units/id/experience.md')] };
    if (!allowed) return assert.rejects(mindPackDraft(s, data), /草稿无效/);
    const draft = await mindPackDraft(s, data);
    assert.deepEqual(draft.terms, { ...data.listDraft, evidence:'' });
    assert.match(draft.asset.fingerprint, /^dataset-v1:[a-f0-9]{64}$/);
    assert.equal(draft.asset.owner, 'S');
    s.assets.push(draft.asset);
    assert.equal(prepare(s, { ...draft.asset, ...draft.terms, actor:'S', type:'list' }).record.mode, mode);
  });
}

// 在相同价格下切换计费方式，旧版本必须失效。由两个独立会话竞争同一挂单。
for (const mode in modes) {
  const from = mode === 'bundle' ? 'perUse' : 'bundle';
  test('Demo SQLite ' + from + ' → ' + mode + '，过期确认、并发重复购买、撤单与再购', async t => {
    const { s, edit, buy } = fixture('Demo', { mode:from });
    const demo = createDemo(s);
    t.after(() => demo.close());
    const seller = demo.forUser('S'), browser1 = demo.forUser('B'), browser2 = demo.forUser('B');
    assert.equal((await seller.execute({ ...edit, title:s.listings[0].title, mode })).status, 'saved');
    await assert.rejects(browser1.execute(buy), /已修改/);
    const latest = { ...buy, listingRevision:1 };
    await assert.rejects(browser1.execute({ ...latest, price:'1' }), /价格已变化/);
    const orders = await Promise.allSettled([browser1.execute(latest), browser2.execute(latest)]);
    assert.equal(orders.filter(r => r.status === 'fulfilled').length, 1);
    assert.match(orders.find(r => r.status === 'rejected').reason.message, /同一挂单已有订单/);
    const state = await browser1.read();
    assert.equal(state.trades.length, 1);
    const [trade] = state.trades;
    assert.equal(trade.status,'ordered');
    assert.equal(trade.mode,mode);
    assert.equal(trade.amount,price);
    assert.ok(render(state, { tab:'trades' }).includes(modes[mode]));
    const cancelled = demo.transfer('B', { action:'cancel', tradeId:trade.id,
      txId:trade.txId, fingerprint:trade.fingerprint });
    assert.equal(cancelled.status, 'failed');
    await assert.rejects(seller.execute({ ...edit, listingRevision:1 }), /不能修改/);
    assert.equal((await browser2.execute(latest)).status, 'ordered');
    assert.deepEqual((await browser1.read()).trades.map(t => t.status), ['ordered','failed']);
  });
}

for (const host of hosts) {
  const cases = host === 'Demo'
    ? [['1',true],['9007199254740993',true]]
    : [['3826',false],['3827',true],['3828',true],['4899999999',true],['4900000000',true],['4900000001',false]];
  for (const [value, allowed] of cases) {
    test([host, '价格', value, allowed ? '允许' : '拒绝'].join(' '), () => {
      const { s,b,list,edit,offer,buy,demand,listing } = fixture(host, { value });
      const quote = { ...demand, actor:'B', type:'demand' };
      const actions = [list,edit,offer,buy,quote];
      assert.equal(fits(demand, listing, s.chain), allowed);
      if (!allowed) {
        for (const cmd of actions) assert.throws(() => prepare(cmd.actor === 'B' ? b : s, cmd), /至少|超出/);
        assert.doesNotMatch(dialog(b,'buy','L'), /创建订单/);
        return;
      }
      for (const cmd of actions) prepare(cmd.actor === 'B' ? b : s, cmd);
      assert.equal(prepare(b, buy).record.amount, value);
      assert.equal(buyerTotal(value, s.chain), BigInt(value) + (s.chain ? 100000n : 0n));
      assert.match(dialog(b, 'buy', 'L'), s.chain ? /创建订单/ : /确认交易 · /);
    });
  }
  for (const value of ['0','-1','+1','01','1.0','1e6',' 10000','10000 ','',10000,null,'１２３']) {
    test(host + ' 拒绝非规范价格 ' + JSON.stringify(value), () => {
      const { s,b,list,edit,buy,demand,offer } = fixture(host, { value });
      for (const cmd of [list,edit,buy,offer,{ ...demand, type:'demand', actor:'B' }]) {
        assert.throws(() => prepare(cmd.actor === 'B' ? b : s, cmd), /测试币金额无效/, cmd.type);
      }
    });
  }
  test(host + ' 无效计费、许可、交付枚举不进入挂单', () => {
    const { s,list,edit } = fixture(host);
    for (const cmd of [list,edit]) for (const key of ['mode','license','delivery']) {
      for (const entry of ['',undefined,null,'__proto__','toString','PERUSE',1]) {
        assert.throws(() => prepare(s,{ ...cmd,[key]:entry }), /整包交易|交易条件/);
      }
    }
  });
  test(host + ' 权属、交付限制、过期需求与许可不匹配', () => {
    const { s,b,listing,demand,buy,offer,edit } = fixture(host);
    assert.throws(() => prepare(s, buy), /身份已变化/);
    assert.throws(() => prepare(s, { ...buy, actor:'S' }), /不能购买自己的/);
    assert.throws(() => prepare(b, { ...edit, actor:'B' }), /只能修改自己/);
    assert.throws(() => prepare(s, { ...edit, fingerprint:'sha256:' + 'f'.repeat(64) }), /不能替换/);
    assert.throws(() => prepare(b, { ...buy,inputFingerprint:'sha256:' + 'f'.repeat(64) }), /仅结果直传/);
    assert.throws(() => prepare(s, offer, demand.expiresAt), /已截止/);
    assert.equal(prepare(s, offer, demand.expiresAt - 1).post.listingId, 'L');
    for (const [key, value, cause] of [['license','resell',/授权用途/],['deliveries',['link'],/交付方式/],['budget','999999',/超出预算/]]) {
      const original = demand[key];
      demand[key] = value;
      assert.equal(fits(demand, listing, s.chain), false);
      assert.throws(() => prepare(s, offer), cause);
      demand[key] = original;
    }
    listing.active = false;
    assert.throws(() => prepare(b, buy), /已失效/);
    assert.throws(() => prepare(s, offer), /已失效/);
  });
  test(host + ' 结果订单必须提交分析请求，仅接受有效输入标识', () => {
    const { b,buy } = fixture(host,{ delivery:'result' });
    assert.throws(() => prepare(b, { ...buy, analysis:' ' }), /分析请求/);
    assert.throws(() => prepare(b, { ...buy, inputFingerprint:'abc' }), /输入文件指纹无效/);
    const inputFingerprint = 'sha256:' + 'b'.repeat(64);
    const info = prepare(b, { ...buy, inputFingerprint });
    assert.deepEqual(info.context, { inputFingerprint, analysis:buy.analysis });
    assert.ok(!Object.hasOwn(info.record, 'analysis') && !Object.hasOwn(info.record, 'inputFingerprint'));
  });
}

test('RC2快照 代理、待核身份和未知备款费禁止新订单', () => {
  const { b, buy } = fixture('RC2快照');
  b.identities[1].ownerDid = 'O';
  assert.throws(() => prepare(b,buy), /代理授权/);
  assert.doesNotMatch(dialog(b,'buy','L'), /创建订单/);
  delete b.identities[1].ownerDid;
  for (const status of ['pending','conflict','recovering']) {
    b.chain.identityStatus = status;
    assert.throws(() => prepare(b,buy), /待核实/);
  }
  b.chain.identityStatus = 'active';
  b.chain.fundingFee = null;
  assert.equal(buyerTotal(price, b.chain), null);
  assert.throws(() => prepare(b,buy), /费用待核实/);
  assert.doesNotMatch(dialog(b,'buy','L'), /创建订单/);
});

test('RC2快照 备款费只计入买家复核，含费上限相差 0.00000001 测试币时刷新有效响应', () => {
  const { s,b,demand,buy,offer } = fixture('RC2快照');
  s.chain.fundingFee = '123';
  demand.maxTotal = '1100122';
  s.offers.push(prepare(s, offer).post);
  const order = { ...buy, demandId:demand.id, maxTotal:'9999999' };
  assert.deepEqual(responsesFor(b, demand), []);
  assert.throws(() => prepare(b,order), /超出含费上限/);
  demand.maxTotal = '1100123';
  assert.equal(responsesFor(b, demand).length, 1);
  assert.equal(prepare(b,order).context.maxTotal,'1100123');
  s.chain.fundingFee = '124';
  assert.throws(() => prepare(b,order), /超出含费上限/);
});

// 比较社区 JS 预检与 RC2 宿主 rc2/market.py 的 _budget 上限；此处不启动 Python 或节点。
for (const [total,ok] of [['103826',false],['103827',true],[String(marketCap),true],[String(marketCap+1n),false]]) {
  test('RC2快照 含费上限 ' + total + (ok ? ' 可保存' : ' 应在写入需求前拒绝'), async t => {
    const { b,demand } = fixture('RC2快照');
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const api = createCommunity({ snapshot:() => b, board:createBoard(db) });
    const action = { ...demand, type:'demand', actor:'B', maxTotal:total };
    let status;
    try { status = (await api.execute(action)).status; } catch (error) {
      assert.match(error.message, /含费上限|范围|预算无效/);
      status = 'rejected';
    }
    const stored = (await api.read()).demands.map(d => d.maxTotal);
    assert.deepEqual({ status, stored }, ok ? { status:'saved', stored:[total] } : { status:'rejected', stored:[] });
  });
}

for (const fundingFee of ['0','1']) {
  test('RC2快照 通用策略最高标价加备款费 ' + (fundingFee === '1' ? '0.00000001' : '0') + ' 测试币，核对下单入口及业务预检', () => {
    const value = String(marketCap - 100000n);
    const { b,buy } = fixture('RC2快照',{ value });
    Object.assign(b.chain,{ maximum:value, isolated:false, fundingFee });
    const ui = dialog(b, 'buy', 'L').includes('创建订单');
    let accepted = true;
    try { prepare(b,buy); } catch (e) {
      assert.match(e.message, /费用|范围|超出|含费/);
      accepted = false;
    }
    const shouldAllow = fundingFee === '0';
    assert.deepEqual({ ui, accepted }, { ui:shouldAllow, accepted:shouldAllow });
  });
}

// 若同一卖家只改变计费方式，双方在选择响应时也应能区分两项。
for (const side of ['卖家提交响应','买家查看响应']) {
  test('Demo ' + side + '时可辨别同名同价的整包和按次挂单', async t => {
    const { s, list } = fixture('Demo');
    const demo = createDemo(s);
    t.after(() => demo.close());
    const seller = demo.forUser('S'), buyer = demo.forUser('B');
    await seller.execute({ ...list,mode:'perUse' });
    const state = await seller.read();
    assert.deepEqual(state.listings.map(l => l.mode), ['perUse','bundle']);
    assert.equal(state.listings[0].title, state.listings[1].title);
    const selling = side === '卖家提交响应';
    if (!selling) {
      for (const l of state.listings) await seller.execute({
        type:'offer', actor:'S', listingId:l.id, price:l.price, demandId:'D',
      });
    }
    const html = dialog(selling ? state : await buyer.read(), 'respond', 'D');
    const rows = selling
      ? [...html.matchAll(/<option\b[^>]*>([^<]*)<\/option>/g)].map(m => m[1])
      : [...html.matchAll(/<div class="note"><h3>.*?<\/h3>\s*<p>(.*?)<\/p>/gs)].map(m => m[1]);
    assert.equal(rows.length, 2);
    assert.notEqual(rows[0],rows[1],'无法区分两种计费方式');
    for (const label of Object.values(modes)) assert.equal(rows.filter(row => row.includes(label)).length, 1);
  });
}
