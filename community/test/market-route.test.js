import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtures } from '../demo/fixtures.js';
import { render } from '../src/views.js';
import { marketRoute } from '../src/market-route.js';

function workspace(hash, embedded = true) {
  const writes = [];
  const location = { pathname: '/', search: '?mode=sample', hash };
  function write(method) {
    return (data, title, url) => {
      assert.equal(data, null);
      writes.push([method, url]);
      location.hash = new URL(url, 'https://local.test').hash;
    };
  }
  const win = Object.assign(new EventTarget(), { location, history: {
    pushState: write('push'), replaceState: write('replace'),
  } });
  const links = (embedded ? ['market'] : []).map(ws => Object.assign(new EventTarget(), {
    dataset: { ws }, classList: { remove() {} },
    setAttribute(key, value) { this[key] = value; }, removeAttribute(key) { delete this[key]; },
  }));
  const doc = { querySelectorAll: () => links, querySelector: selector => selector === '#community' };
  return { win, doc, links, writes, route: marketRoute(doc, win) };
}

test('独立社区与工作台均支持评估书签，保留查询参数且刷新不重复写入历史', () => {
  for (const embedded of [true, false]) {
    const { doc, links, writes, route } = workspace('#assess', embedded);
    assert.equal(route.embedded, embedded);
    assert.equal(route.startTab(), 'assess');
    route.show('assess');
    assert.deepEqual(writes, []);
    if (embedded) {
      assert.equal(doc.title, '数据评估 · Web3AI');
      assert.equal(links[0]['aria-current'], 'page');
    } else assert.equal(doc.title, undefined);
    route.show('demands', true);
    route.show('assess');
    route.show('assess');
    assert.deepEqual(writes, [['replace', '/?mode=sample'], ['push', '/?mode=sample#assess']]);
  }
});

test('侧栏点击站内切换，组合键仍交浏览器处理，后退前进不重复写入历史', () => {
  const { win, route, links, writes } = workspace('');
  const events = [];
  route.listen((key, history) => {
    events.push([key, history]);
    route.show(key);
  });
  for (const metaKey of [true, false]) {
    const click = Object.assign(new Event('click', { cancelable: true }), { button: 0, metaKey });
    links[0].dispatchEvent(click);
    assert.equal(click.defaultPrevented, !metaKey);
  }
  for (const hash of ['', '#assess']) {
    win.location.hash = hash;
    win.dispatchEvent(new Event('hashchange'));
  }
  assert.deepEqual(events, [['market', false], ['market', true], ['assess', true]]);
  assert.equal(writes.length, 0);
});

test('钱包只跳转一次到我的交易，保留参数，普通入口与交接凭证不受影响', () => {
  const { route, writes } = workspace('#trades');
  assert.equal(route.startTab(), 'trades');
  assert.deepEqual(writes, [['replace', '/?mode=sample']]);
  assert.equal(route.startTab(), 'plaza');
  const handoff = workspace('#handoff=once');
  assert.equal(handoff.route.startTab(), 'plaza');
  assert.deepEqual(handoff.writes, []);
});

test('市场路由不提前清除交接凭证，不接管宿主页面', () => {
  const { win, route, writes } = workspace('#handoff=once');
  route.show('plaza');
  assert.equal(win.location.hash, '#handoff=once');
  assert.equal(writes.length, 0);
  assert.equal(marketRoute({ querySelectorAll: () => [] }, win), undefined);
});

test('独立社区和工作台均保留四个页签、卡片评估和交易入口', () => {
  const s = fixtures();
  s.did = s.identities[0].did;
  for (const workspace of [true, false]) {
    s.workspace = workspace;
    const tabs = ['plaza', 'demands', 'assess', 'trades'];
    for (const tab of tabs) {
      const html = render(s, { tab }, true);
      const nav = html.match(/<nav>(.*?)<\/nav>/s)[1];
      assert.deepEqual([...nav.matchAll(/data-id="([^"]+)"/g)].map(m => m[1]), tabs);
      assert.match(html, workspace ? /数据市场/ : /DataSovereign/);
      assert.match(html, /切换演示身份/);
      if (tab === 'assess') assert.match(html, /class="assessment"/);
      if (tab === 'plaza') assert.match(html, /data-action="assess-listing" data-id="l1".*?评估和匹配.*?data-action="buy" data-id="l1"/s);
      if (tab === 'demands') assert.match(html, /data-action="assess-demand" data-id="d1".*?数据评估.*?data-action="respond" data-id="d1"/s);
    }
  }
});

test('独立社区链模式提供状态入口，工作台继续使用宿主导航', () => {
  const state = { ...fixtures(), chain: { team: true, height: 25 }, did: 'did:demo:alex' };
  const standalone = render(state, { tab: 'assess' });
  assert.match(standalone, /href="\/chain.html".*团队测试链 #25/);
  assert.doesNotMatch(render({ ...state, workspace:true }, { tab: 'assess' }), /href="\/chain.html"/);
});
