import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeConfig } from './runtime-config.mjs';

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'web3ai-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.runtime'));
  return { root, write: text => writeFileSync(join(root, '.runtime/config.json'), text) };
}

test('未配置时从包内启动隔离链，命令行可显式切换', t => {
  const { root } = project(t);
  const config = runtimeConfig(root, [], {});
  assert.equal(config.demo, false);
  assert.equal(config.node, join(root, '.runtime/node/src/bitcoind'));
  assert.equal(config.python, join(root, '.runtime/wallet-python/bin/python'));
  assert.equal(runtimeConfig(root, ['--demo'], {}).demo, true);
  assert.throws(() => runtimeConfig(root, ['--demo', '--isolated'], {}), /用法/);
});

test('配置文件按包根目录解析，显式参数和环境变量优先', t => {
  const { root, write } = project(t);
  write(JSON.stringify({ mode: 'demo', node: 'custom/bin', python: '/local/python', libcrypto: 'lib/crypto' }));
  const first = runtimeConfig(root, [], {});
  assert.equal(first.demo, true);
  assert.equal(first.node, join(root, 'custom/bin'));
  assert.equal(first.python, '/local/python');
  assert.equal(first.libcrypto, join(root, 'lib/crypto'));
  const next = runtimeConfig(root, ['--isolated'], { XCHAIN_BIN: '/other/bin', XCHAIN_OPENSSL_LIB: '/other/lib' });
  assert.equal(next.demo, false);
  assert.equal(next.node, '/other/bin');
  assert.equal(next.libcrypto, '/other/lib');
});

test('拒绝错误配置、外部网络和额外字段，错误信息不回显输入', t => {
  const { root, write } = project(t);
  for (const raw of ['null', '[]', '{"mode":"mainnet"}', '{"node":1}', '{"python":""}', '{"apiKey":"secret"}', '{"secret"']) {
    write(raw);
    assert.throws(() => runtimeConfig(root, [], {}), e => /config.json/.test(e.message) && !e.message.includes('secret'));
  }
});
