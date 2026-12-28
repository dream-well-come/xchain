import assert from 'node:assert/strict';
import { test } from 'node:test';
import { communityOrigin } from '../../wallet/integration/origins.mjs';

test('no implicit website permissions, one explicit HTTPS origin', () => {
  assert.equal(communityOrigin([]), null);
  for (const flag of ['--community', '--seed'])
    for (const suffix of ['', '/'])
      assert.equal(communityOrigin([flag, 'https://market-1.example.org' + suffix]), 'https://market-1.example.org');
});
test('ambiguous origins and extra flags fail closed', () => {
  for (const v of ['http://market.example.org', 'https://*.example.org', 'https://example.org:443',
    'https://example.org:8000', 'https://user@example.org', 'https://example.org?', 'https://example.org/#',
    'https://example.org/app', 'https://example.org/..', 'https://localhost', 'https://127.0.0.1',
    'https://[::1]', 'https://example.org.', 'https://-abc.example', 'https://example..org', ''])
    for (const flag of ['--community', '--seed'])
      assert.throws(() => communityOrigin([flag, v]), v);
  for (const flag of ['--community', '--seed']) {
    assert.throws(() => communityOrigin([flag]));
    assert.throws(() => communityOrigin([flag, 'https://example.org', 'https://example.com']));
  }
  assert.throws(() => communityOrigin(['--origin', 'https://example.org']));
});
test('seed builds need a dedicated site distinct from loopback, wallet and faucet services', () => {
  for (const host of ['market.localhost', 'wallet.xchain-team.workers.dev', 'faucet.xchain-team.workers.dev'])
    assert.throws(() => communityOrigin(['--seed', 'https://' + host]), host);
  assert.throws(() => communityOrigin(['--seed', 'https://example.org', '--community', 'https://example.com']));
});
