import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtures } from '../demo/fixtures.js';
import { render } from '../src/views.js';
import { marketRoute } from '../src/market-route.js';

function workspace(hash) {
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
  const links = ['market'].map(ws => Object.assign(new EventTarget(), {
    dataset: { ws }, classList: { remove() {} },
    setAttribute(key, value) { this[key] = value; }, removeAttribute(key) { delete this[key]; },
  }));
  const doc = { querySelectorAll: () => links,
    body: { classList: { toggle(key, enabled) { doc[key] = enabled; } } } };
  return { win, doc, links, writes, route: marketRoute(doc, win) };
}

test('旧评估书签只打开市场，保留原查询参数且不增加历史记录', () => {
  const { doc, links, writes, route } = workspace('#assess');
  assert.equal(route.startTab(), 'plaza');
  route.show();
  assert.equal(doc.title, '数据市场 · Web3AI');
  assert.equal(links[0]['aria-current'], 'page');
  assert.deepEqual(writes, [['replace', '/?mode=sample']]);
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
  assert.deepEqual(events, [['market', false], ['market', false]]);
  assert.equal(writes.length, 1);
});

test('钱包只跳转一次到我的交易，保留参数，普通入口与交接凭证不受影响', () => {
  const { route, writes } = workspace('#trades');
  assert.equal(route.startTab(), 'trades');
  assert.deepEqual(writes, [['replace', '/?mode=sample']]);
  assert.equal(route.startTab(), 'plaza');
  assert.equal(workspace('#assess').route.startTab(), 'plaza');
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

test('独立市场和工作台均只显示三个页签，旧评估视图回落到数据广场', () => {
  const s = fixtures();
  s.did = s.identities[0].did;
  for (const workspace of [true, false]) {
    s.workspace = workspace;
    for (const tab of ['plaza', 'demands', 'trades', 'assess']) {
      const html = render(s, { tab }, true);
      const nav = html.match(/<nav>(.*?)<\/nav>/s)[1];
      assert.deepEqual([...nav.matchAll(/data-id="([^"]+)"/g)].map(m => m[1]), ['plaza', 'demands', 'trades']);
      assert.doesNotMatch(html, /评估|data-action="assess/);
      assert.match(html, /切换演示身份/);
      if (tab === 'assess') assert.equal(html, render(s, { tab: 'plaza' }, true));
    }
  }
});
