import assert from 'node:assert/strict';
import test from 'node:test';
import { mindPackPort, renderWebUiHtml } from '../src/web/ui.js';
import { startWebServer } from '../src/web/server.js';

for (const market of [4173, 4178, 4179, 4197] as const) {
  test('standalone MindPack has a paired market return link and guarded handoff on ' + market, () => {
    const html = renderWebUiHtml(market, false);
    const list = html.match(/<select id="marketHost">(.+?)<\/select>/)![1];
    const script = html.match(/<script>([\s\S]+?)<\/script>/)![1];
    assert.doesNotThrow(() => new Function(script));
    assert.match(html, /<title>MindPack · 个人 AI 经验资产库<\/title>/);
    assert.ok(html.includes('<nav aria-label="MindPack">') && html.includes('经验库'));
    assert.ok(html.includes('常用主题') && html.includes('data-a="tag"'));
    assert.ok(html.includes('data-a="collapse"') && html.includes('data-a="openMarket"'));
    assert.doesNotMatch(html, /数据提炼|数据评估|我的钱包|提炼记录|data-ws-page|refine-nav|\/workspace\.(css|js)/);
    assert.ok(html.includes('data-market-port="' + market + '"'));
    assert.ok(html.includes('href="http://127.0.0.1:' + market + '/" rel="noreferrer"'));
    assert.ok(list.includes('<option selected>http://127.0.0.1:' + market + '</option>'));
    const expected = market === 4197 ? 4797 : market === 4179 ? 4788 : 4789;
    assert.equal(mindPackPort(market), expected);
    const markets = market === 4179 || market === 4197 ? [market] : [4173, 4178];
    const ports = [...html.matchAll(/http:\/\/127\.0\.0\.1:(\d+)/g)].map(m => Number(m[1]));
    assert.deepEqual(new Set(ports), new Set([...markets, expected]));
    assert.equal(list.match(/<option/g)?.length, markets.length);
    assert.equal(html.includes('/login.html'), market === 4197);
  });
}

test('mismatched market ports are rejected before opening a socket', () => {
  const previous = process.env.WEB3AI_MARKET_PORT;
  try {
    for (const [target, port] of [
      ['4178',4797], ['4197',4789], ['4179',4789], ['4178',4788],
      ['4197',4788], ['4179',4797], ['4000',4789], ['',4788], ['',4797],
    ] as const) {
      process.env.WEB3AI_MARKET_PORT = target;
      assert.throws(() => startWebServer(port), /配对/);
    }
  } finally {
    if (previous == null) delete process.env.WEB3AI_MARKET_PORT;
    else process.env.WEB3AI_MARKET_PORT = previous;
  }
});
