import test from 'node:test';
import assert from 'node:assert/strict';
import { renderWebUiHtml } from '../src/web/ui.js';
import { startWebServer } from '../src/web/server.js';

const market = 'https://market.example.org';

test('指定部署站点时只展示该目标，仍从本机同源生成授权包', () => {
  const html = renderWebUiHtml(4178, false, market);
  assert.ok(html.includes('<option selected>'+market+'</option>'));
  assert.ok(html.includes('href="'+market+'/"'));
  assert.doesNotMatch(html,/127\.0\.0\.1:41/);
  assert.match(html,/127\.0\.0\.1:4789/);
  assert.ok(html.includes("fetch('/api/xchain/community/pack'"));
  assert.doesNotThrow(() => new Function(html.match(/<script>([\s\S]+?)<\/script>/)![1]));
});

test('不允许跨网络、非 HTTPS、通配域名、任意端口或注入配置', () => {
  const {WEB3AI_PUBLIC_ORIGIN,WEB3AI_MARKET_PORT} = process.env;
  try {
    delete process.env.WEB3AI_MARKET_PORT;
    for (const bad of ['', '*', 'http://market.example.org', 'https://127.0.0.1', market+'/',
      market+':443', market+'#x', market+'?q=x', 'https://user@market.example.org',
      'https://*.example.org', market+'</script>', market+'.', 'https://example.org-',
      'https://tools.localhost','https://wallet.xchain-team.workers.dev','https://faucet.xchain-team.workers.dev']) {
      process.env.WEB3AI_PUBLIC_ORIGIN = bad;
      assert.throws(() => startWebServer(4789),/HTTPS/);
    }
    process.env.WEB3AI_PUBLIC_ORIGIN = market;
    assert.throws(() => startWebServer(4788), /配对/);
    assert.throws(() => startWebServer(4797), /配对/);
    process.env.WEB3AI_MARKET_PORT='4178';
    assert.throws(() => startWebServer(4789), /不能同时/);
  } finally {
    if (WEB3AI_PUBLIC_ORIGIN == null) delete process.env.WEB3AI_PUBLIC_ORIGIN;
    else process.env.WEB3AI_PUBLIC_ORIGIN = WEB3AI_PUBLIC_ORIGIN;
    if (WEB3AI_MARKET_PORT == null) delete process.env.WEB3AI_MARKET_PORT;
    else process.env.WEB3AI_MARKET_PORT = WEB3AI_MARKET_PORT;
  }
});
