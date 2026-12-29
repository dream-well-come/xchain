import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtures } from '../demo/fixtures.js';
import { browseRows, render } from '../src/views.js';
import { dialog } from '../src/dialogs.js';
import { reportView } from '../src/assessment-view.js';

test('两个广场按发布身份筛选，推广、模型排序及同名身份不能引入其他范围的记录', () => {
  const s = fixtures();
  for (const [tab, rows, field] of [['plaza', s.listings, 'seller'], ['demands', s.demands, 'buyer']]) {
    s.did = rows[0][field];
    s.identities.find(i => i.did === rows[1][field]).name = s.identities.find(i => i.did === s.did).name;
    rows[1].promotedUntil = Date.now() + 60000;
    const ranking = new Map(rows.map((r, i) => [r.id, -i]));
    const mine = browseRows(s, { tab, owner: 'mine', ranking });
    const others = browseRows(s, { tab, owner: 'others', ranking });
    assert.deepEqual(mine, rows.filter(r => r[field] === s.did).reverse());
    assert.deepEqual(others, rows.filter(r => r[field] !== s.did).reverse());
    assert.equal(browseRows(s, { tab }).length, mine.length + others.length);
    assert.equal((render(s, { tab }).match(/class="owner-badge"/g) ?? []).length, mine.length);
    assert.doesNotMatch(render(s, { tab, owner: 'others' }), /class="owner-badge"/);
    if (tab === 'plaza') rows[0].active = false;
    else rows[0].expiresAt = 1;
    assert.ok(!browseRows(s, { tab, owner: 'mine' }).includes(rows[0]));
  }
});

test('先筛选归属再统计标签、计数和分页，匹配自己的数据排除本人需求', () => {
  const s = fixtures();
  s.did = s.listings[0].seller;
  s.listings = Array.from({ length: 52 }, (_, i) => ({
    ...s.listings[i % 2], id: 'item' + i, tags: [i % 2 ? '外部分类' : '本方分类'],
  }));
  const page = render(s, { tab: 'plaza', owner: 'mine', page: 1 });
  assert.match(page, /26 条挂单/);
  assert.match(page, /本方分类 · 26 条/);
  assert.doesNotMatch(page, /外部分类/);
  assert.equal(page.match(/class="card"/g).length, 2);
  s.did = s.demands[0].buyer;
  const asset = { title: s.demands[0].title };
  assert.ok(!browseRows(s, { tab: 'demands', asset }).some(d => d.buyer === s.did));
});

test('自己的数据可评估但不可自购，需求标题为纯文本', () => {
  const s = fixtures();
  s.listings = [s.listings[0]];
  s.did = s.listings[0].seller;
  const plaza = render(s, { tab: 'plaza' });
  assert.match(plaza, /评估和匹配/);
  assert.doesNotMatch(plaza, /data-action="buy"/);
  s.demands[0].title = '需求<样例>';
  const demands = render(s, { tab: 'demands' });
  assert.match(demands, /需求&lt;样例&gt;/);
  assert.doesNotMatch(demands, /<button[^>]*>[^<]*需求&lt;样例&gt;/);
  assert.match(demands, /data-action="assess-demand"/);
});

test('独立版保留评估页签，关闭 AI 也能在直接发布与带需求评估之间选择', () => {
  const s = fixtures();
  s.did = 'did:demo:alex';
  const page = render(s, { tab: 'assess', model: null });
  assert.match(page, /data-action="tab" data-id="assess"/);
  assert.match(page, /class="assessment"/);
  const publish = dialog(s, 'list', '', 'd3', null);
  assert.match(publish, /data-source-file/);
  assert.match(publish, /data-source-url/);
  assert.match(publish, /data-action="assess-data" data-id="" data-demand="d3"/);
});

test('仅展示有效响应，评估和交易都绑定同一挂单与需求并安全转义', () => {
  const s = fixtures();
  const [d] = s.demands, [listing] = s.listings;
  s.did = d.buyer;
  d.id = 'd"1';
  listing.id = 'l"1';
  listing.title = '明细<样例>';
  s.listings = [listing, { ...listing, id: 'inactive', active: false },
    { ...listing, id: 'over', price: '1501' }, { ...listing, id: 'wrong', seller: 'other' }];
  s.offers = s.listings.map(l => ({ demandId: d.id, listingId: l.id, seller: listing.seller }));
  s.offers.push(s.offers[0], { ...s.offers[0], listingId: 'missing' });
  assert.match(render(s, { tab: 'demands' }), /查看响应 \(1\)/);
  const html = dialog(s, 'respond', d.id);
  assert.match(html, /明细&lt;样例&gt;/);
  const buttons = html.match(/<button\b[^>]*>/g);
  for (const action of ['assess-listing', 'buy']) {
    const matches = buttons.filter(b => b.includes(`data-action="${action}"`));
    assert.equal(matches.length, 1);
    assert.match(matches[0], /data-id="l&quot;1"/);
    assert.match(matches[0], /data-demand="d&quot;1"/);
  }
});

test('历史交易可查看已下架数据，原记录缺失时仍可查看交易详情', () => {
  const s = fixtures();
  const [trade] = s.trades;
  s.did = trade.buyer;
  s.trades = [trade];
  const listing = s.listings.find(l => l.id === trade.listingId);
  listing.active = false;
  assert.match(render(s, { tab: 'trades' }), /data-action="details"/);
  const details = dialog(s, 'details', listing.id);
  assert.ok(details.includes(listing.fingerprint));
  assert.doesNotMatch(details, /data-action="(buy|assess-listing)"/);
  s.listings = [];
  assert.match(render(s, { tab: 'trades' }), /交易详情/);
  assert.ok(dialog(s, 'trade', trade.id).includes(trade.txId));
});

test('评估自己的挂单后，响应只使用刚评估的一份，已响应时不替换为另一份', () => {
  const s = fixtures();
  const [d] = s.demands, [first] = s.listings;
  s.did = first.seller;
  s.listings.push({ ...first, id: 'second', title: '另一份销售数据' });
  const result = reportView({ matches: [{ ...d, issues: [], hits: [], total: 1 }] }, { ownListing: 'second', targeted: true });
  assert.match(result, /data-action="offer" data-id="second" data-demand="d1"/);
  const confirm = () => dialog(s, 'offer', 'second', d.id);
  assert.match(confirm(), /另一份销售数据/);
  assert.ok(!confirm().includes(first.title));
  s.offers.push({ listingId: 'second', demandId: d.id, seller: s.did });
  assert.match(confirm(), /已提交响应/);
  assert.doesNotMatch(confirm(), /name="listingId"/);
});
