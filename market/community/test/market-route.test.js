import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtures } from '../demo/fixtures.js';
import { render } from '../src/views.js';
import { setup } from '../src/assessment-view.js';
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
  const links = ['market', 'assess'].map(ws => Object.assign(new EventTarget(), {
    dataset: { ws }, classList: { remove() {} },
    setAttribute(key, value) { this[key] = value; }, removeAttribute(key) { delete this[key]; },
  }));
  const doc = { querySelectorAll: () => links,
    body: { classList: { toggle(key, enabled) { doc[key] = enabled; } } } };
  return { win, doc, links, writes, route: marketRoute(doc, win) };
}

test('评估直达只激活一个入口，标题、布局和地址同步，原页面参数保留', () => {
  const { doc, links, writes, route } = workspace('#assess');
  route.show(route.current());
  assert.equal(doc.title, '数据评估 · Web3AI');
  assert.ok(doc['workspace-assessing']);
  assert.equal(links[1]['aria-current'], 'page');
  assert.equal(links[0]['aria-current'], undefined);
  route.show('plaza');
  route.show('trades');
  assert.equal(doc.title, '数据市场 · Web3AI');
  assert.equal(doc['workspace-assessing'], false);
  assert.equal(links[0]['aria-current'], 'page');
  assert.equal(links[1]['aria-current'], undefined);
  route.show('assess');
  route.show('trades', true);
  assert.deepEqual(writes, [['push', '/?mode=sample'], ['push', '/?mode=sample#assess'], ['replace', '/?mode=sample']]);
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
    links[1].dispatchEvent(click);
    assert.equal(click.defaultPrevented, !metaKey);
  }
  for (const hash of ['', '#assess']) {
    win.location.hash = hash;
    win.dispatchEvent(new Event('hashchange'));
  }
  assert.deepEqual(events, [['assess', false], ['market', true], ['assess', true]]);
  assert.equal(writes.length, 1);
});

test('钱包只跳转一次到我的交易，保留参数，普通入口与交接凭证不受影响', () => {
  const { route, writes } = workspace('#trades');
  assert.equal(route.startTab(), 'trades');
  assert.deepEqual(writes, [['replace', '/?mode=sample']]);
  assert.equal(route.startTab(), 'plaza');
  assert.equal(workspace('#assess').route.startTab(), 'assess');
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

test('统一市场仅保留三个子页面，评估独立展示，保留身份、设置与响应返回入口', () => {
  const s = fixtures();
  s.did = s.identities[0].did;
  assert.match(render(s, { tab: 'plaza' }), /data-action="tab" data-id="assess"/);
  s.workspace = true;
  for (const tab of ['plaza', 'demands', 'trades']) {
    const html = render(s, { tab });
    const nav = html.match(/<nav>(.*?)<\/nav>/s)[1];
    assert.deepEqual([...nav.matchAll(/data-id="([^"]+)"/g)].map(m => m[1]), ['plaza', 'demands', 'trades']);
  }
  const html = render(s, { tab: 'assess' }, true) +
    setup(s, 'auto', { listing: 'L', demand: 'D', back: { tab: 'demands' } });
  assert.doesNotMatch(html, /<nav>|DataSovereign/);
  assert.equal(html.match(/<h1>数据评估<\/h1>/g).length, 1);
  for (const key of ['切换演示身份', '刷新记录', '大模型设置', '返回响应列表']) assert.ok(html.includes(key));
});
