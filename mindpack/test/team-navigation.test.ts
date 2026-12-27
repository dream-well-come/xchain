import assert from 'node:assert/strict';
import test from 'node:test';
import { renderWebUiHtml } from '../src/web/ui.js';
import { startWebServer } from '../src/web/server.js';

for (const market of [4173, 4178, 4197] as const) {
  test('community handoff uses matching local market and origin for ' + market, () => {
    const html = renderWebUiHtml(market, false);
    const list = html.match(/<select id="marketHost">(.+?)<\/select>/)![1];
    const script = html.match(/<script>([\s\S]+?)<\/script>/)![1];
    assert.doesNotThrow(() => new Function(script));
    assert.ok(html.includes('data-market-port="' + market + '"'));
    assert.ok(list.includes('<option selected>http://127.0.0.1:' + market + '</option>'));
    if (market === 4197) {
      assert.doesNotMatch(html, /127\.0\.0\.1:(4173|4178|4789)/);
      assert.match(html, /127\.0\.0\.1:4797/);
      assert.match(html, /4197\/login\.html/);
      assert.equal(list.match(/<option/g)?.length, 1);
    } else {
      assert.doesNotMatch(html, /127\.0\.0\.1:(4197|4797)/);
      assert.match(html, /127\.0\.0\.1:4789/);
      assert.equal(list.match(/<option/g)?.length, 2);
    }
  });
}
test('mismatched team ports are rejected before opening a socket', () => {
  const previous = process.env.WEB3AI_MARKET_PORT;
  try {
    process.env.WEB3AI_MARKET_PORT = '4178';
    assert.throws(() => startWebServer(4797), /配对/);
    process.env.WEB3AI_MARKET_PORT = '4197';
    assert.throws(() => startWebServer(4789), /配对/);
  } finally {
    if (previous == null) delete process.env.WEB3AI_MARKET_PORT;
    else process.env.WEB3AI_MARKET_PORT = previous;
  }
});
