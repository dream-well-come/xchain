import test from 'node:test';
import assert from 'node:assert/strict';
import { purchasedFileLookup, resale } from '../src/rights.js';
import { datasetFile, fingerprintOf } from '../src/fingerprint.js';
import { rightsView, updateRights } from '../src/rights-view.js';
import { dialog } from '../src/dialogs.js';
import { responsesFor } from '../src/community.js';
import { createDemo } from '../demo/adapter.js';
import { fixtures } from '../demo/fixtures.js';

const fingerprint = 'sha256:' + 'a'.repeat(64);
const actor = 'did:demo:lab', seller = 'did:demo:lin', agent = 'did:demo:agent';
const listing = { id: 'original', seller, fingerprint, delivery: 'key', license: 'use', price: '900', mode: 'bundle', active: false };
const trade = { id: 'order', txId: 'tx', height: 101, index: 0, listingId: listing.id, amount: listing.price,
  seller, buyer: actor, delivered: true, status: 'confirmed' };
const state = { did: actor, listings: [listing], trades: [trade], identities: fixtures().identities };
const withTrade = patch => resale({ ...state, trades: [{ ...trade, ...patch }] }, fingerprint);

test('只认已确认且已交付原件的同指纹购买，不以同指纹挂单或分析结果认定转售', () => {
  assert.equal(resale(state, fingerprint).blocked, true);
  assert.equal(resale(state, fingerprint, seller), null);
  assert.equal(resale(state, 'stream-v1:' + 'a'.repeat(64)), null);
  for (const patch of [{ status: 'pending' }, { status: 'failed' }, { status: 'ordered' },
    { height: null }, { txId: '' }, { amount: '0' }, { seller: 'other' }, { buyer: 'other' },
    { listingId: 'missing' }, { delivery: 'result' }]) assert.equal(withTrade(patch), null);
  assert.equal(resale({ ...state, listings: [{ ...listing, delivery: 'result' }] }, fingerprint), null);
});

test('同指纹原件和链接已结清但未签收只作提示，既有明确条款仍然生效', () => {
  for (const delivery of ['key', 'link']) {
    const fp = delivery === 'key' ? fingerprint : 'link-v1:' + 'd'.repeat(64);
    const pending = { ...trade, id: 'other', txId: 'tx2', listingId: 'gone', fingerprint: fp, delivery, delivered: false, license: 'resell' };
    const check = trades => resale({ ...state, trades }, fp);
    for (const delivered of [undefined, false, 'true']) {
      const notice = check([{ ...pending, delivered }]);
      assert.equal(notice.blocked, false);
      assert.match(notice.message, /授权待核验/);
    }
    const signed = { ...pending, id: 'signed', txId: 'tx3', delivered: true, license: 'use' };
    for (const trades of [[pending, signed], [signed, pending]]) assert.equal(check(trades).blocked, true);
    assert.match(check([pending, { ...signed, license: 'resell' }]).message, /含转售许可/);
    assert.equal(check([{ ...pending, delivery: 'result' }]), null);
  }
});

test('有任一明确转售许可即允许并提示。未知、冲突授权仅提示核对', () => {
  const contract = { ...trade, id: 'other', txId: 'tx2', listingId: 'removed', fingerprint, delivery: 'key', license: 'resell' };
  for (const trades of [[trade, contract], [contract, trade]]) {
    const result = resale({ ...state, trades }, fingerprint);
    assert.equal(result.blocked, false);
    assert.match(result.message, /含转售许可/);
  }
  assert.equal(withTrade({ ...contract, license: 'train' }).blocked, true);
  assert.equal(resale({ ...state, trades: [trade, { ...contract, license: undefined }] }, fingerprint).blocked, true);
  for (const patch of [{ license: 'resell' }, { ...contract, license: undefined }, { ...contract, delivery: undefined },
    { license: '未知' }, { mode: 'perUse' }]) {
    const result = withTrade(patch);
    assert.equal(result.blocked, false);
    assert.match(result.message, /无法确认/);
  }
});

test('宿主关联的代理和主身份一并检查，同一主体间的转移不视为上游许可', () => {
  assert.equal(resale(state, fingerprint, agent).blocked, true);
  assert.equal(withTrade({ buyer: agent }).blocked, true);
  assert.equal(withTrade({ buyer: agent, seller: actor, listingId: 'transfer', fingerprint, delivery: 'key', license: 'use' }), null);
});

test('已购 ZIP、快照、普通文件换方式导入，按完整字节核查，改名无效，内容改变不拦截', async () => {
  const zip = await datasetFile([new File(['a'], 'a.txt'), new File(['b'], 'b.txt')]);
  const same = new File([zip], 'renamed.bin');
  const other = new File([zip, 'x'], 'copy.zip');
  const fingerprints = await Promise.all(['sha256', 'dataset-v1', 'stream-v1'].map(k => fingerprintOf(zip, k)));
  for (const fingerprint of fingerprints) {
    const snapshot = { ...state, did: agent, listings: [{ ...listing, fingerprint }] };
    const find = purchasedFileLookup(snapshot);
    for (const current of fingerprints) {
      const purchased = await find(same, current);
      assert.equal(purchased, fingerprint);
      assert.equal(resale(snapshot, purchased).blocked, true);
    }
    assert.equal(await find(other, await fingerprintOf(other)), null);
  }
});

test('仅复算本人已交付的其他指纹种类，每种只算一次，识别转售许可并支持取消', async () => {
  const file = new File(['abc'], 'a.txt');
  const current = await fingerprintOf(file);
  const stream = await fingerprintOf(file, 'stream-v1');
  const listings = [{ ...listing, fingerprint: stream, license: 'resell' }];
  const find = purchasedFileLookup({ ...state, listings, trades: [trade, { ...trade, id: 't2' }] });
  assert.equal(await find(null, stream), stream);
  for (const patch of [{ buyer: 'other' }, { delivered: false }, { delivery: 'result' }]) {
    const skip = purchasedFileLookup({ ...state, listings, trades: [{ ...trade, ...patch }] });
    assert.equal(await skip(null, current), null);
  }
  assert.equal(await purchasedFileLookup(state)(null, current), null);
  await assert.rejects(find(file, current, AbortSignal.abort()), { name: 'AbortError' });
  let reads = 0;
  const counted = { size: file.size, stream: () => { reads++; return file.stream(); } };
  assert.equal(await find(counted, current), stream);
  assert.equal(reads, 1);
  assert.equal(resale({ ...state, listings }, stream).blocked, false);
  const changed = new File(['abd'], 'a.txt');
  const changedCounted = { size: changed.size, stream: () => { reads++; return changed.stream(); } };
  assert.equal(await find(changedCounted, await fingerprintOf(changed)), null);
  assert.equal(reads, 2);
});

test('不调用 AI 也允许保存个人资产，阻止未获授权的新挂单、报价和购买，按最新成交状态复核', async t => {
  const seed = fixtures();
  const relist = { ...listing, id: 'secondary', seller: actor, active: true };
  seed.listings.push(relist);
  const receipt = { ...trade, fingerprint, delivery: 'key', license: 'train' };
  seed.trades.push(receipt);
  const demo = createDemo(seed);
  t.after(demo.close);
  const api = demo.forUser(actor);
  await api.execute({ actor, type: 'asset', fingerprint, title: '重命名', level: 'processed', summary: '独立保存' });
  const list = { actor, type: 'list', fingerprint, summary: '自主声明', license: 'resell', mode: 'perUse', delivery: 'result', price: '1' };
  await assert.rejects(api.execute({ ...list, report: { blocked: false } }), /未获转售许可/);
  const bid = { actor, type: 'offer', demandId: 'd1', listingId: relist.id, price: relist.price };
  await assert.rejects(api.execute(bid), /未获转售许可/);
  await assert.rejects(demo.forUser(seller).execute({ actor: seller, type: 'buy', listingId: relist.id, price: relist.price }), /未获转售许可/);
  receipt.status = 'pending';
  assert.equal((await api.execute(list)).status, 'saved');
  receipt.status = 'confirmed';
  receipt.license = 'resell';
  assert.equal((await api.execute(list)).status, 'saved');
});

test('既有资产、评估草稿及切换资产时使用同一上游授权提示，普通文件可直接发布', () => {
  const asset = { owner: actor, fingerprint, title: '转售测试', summary: '摘要' };
  const s = { ...fixtures(), ...state, assets: [asset] };
  const blank = dialog(s, 'list');
  assert.doesNotMatch(blank, /未获转售许可|转售测试/);
  assert.match(blank, /<button class="primary" disabled>确认发布/);
  const draft = dialog(s, 'list', '', '', '', { asset });
  assert.match(draft, /未获转售许可/);
  assert.match(draft, /<button class="primary" disabled>确认发布/);
  const notice = {}, button = {};
  const form = { elements: { fingerprint: { value: fingerprint } },
    querySelector: key => key === '[data-rights]' ? notice : button };
  updateRights(form, s);
  assert.equal(notice.innerHTML, rightsView(s, fingerprint).html);
  assert.equal(button.disabled, true);
  form.elements.fingerprint.value = 'sha256:' + 'b'.repeat(64);
  updateRights(form, s);
  assert.equal(notice.innerHTML, '');
  assert.equal(notice.hidden, true);
  assert.equal(button.disabled, false);
});

test('查看和购买按卖方身份核验，需方和供方均过滤受限响应，授权恢复后保持关联', () => {
  const secondary = { ...listing, id: 'secondary', title: '测试转售', seller: actor, active: true };
  const s = { ...fixtures(), ...state, listings: [{ ...listing }, secondary] };
  const d = { ...s.demands[0], buyer: seller };
  s.demands = [d];
  assert.doesNotMatch(dialog(s, 'offer', secondary.id, d.id), /提交响应/);
  assert.equal(rightsView(s, fingerprint, seller).html, '');
  s.did = seller;
  s.offers = [{ demandId: d.id, seller: actor, listingId: secondary.id }];
  assert.deepEqual(responsesFor(s, d), []);
  assert.doesNotMatch(dialog(s, 'respond', d.id), /查看并交易/);
  assert.match(dialog(s, 'details', secondary.id), /未获转售许可/);
  assert.match(dialog(s, 'buy', secondary.id), /<button class="primary" disabled>确认交易/);
  s.listings[0].license = 'resell';
  assert.deepEqual(responsesFor(s, d), [secondary]);
  const buy = dialog(s, 'buy', secondary.id, d.id);
  assert.match(buy, /含转售许可/);
  assert.match(buy, /name="demandId" value="d1"/);
  assert.match(buy, /<button class="primary">确认交易/);
});
