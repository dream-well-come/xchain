// Exercise the shipped browser tests in a throwaway copy. Change only the two
// loopback port literals, keeping exact host, Origin and negative checks in place.
import { spawnSync } from 'node:child_process';
import { cpSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, symlinkSync, rmSync, openSync, closeSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strict as assert } from 'node:assert';

const root = fileURLToPath(new URL('../../', import.meta.url));
const out = join(root, process.argv.includes('--r9') ? 'logs/r9/handoff' : 'logs/qa/handoff');
mkdirSync(out, { recursive: true });
const temp = mkdtempSync(join(out, 'instance-'));
const summary = join(out, 'summary.tsv');
const env = {
  ...process.env, RC2_TEST_PORT: '4496', ICE_SERVERS: '[]',
  XCHAIN_PYTHON: process.env.XCHAIN_PYTHON || join(root, '.runtime/python/bin/python'),
  XCHAIN_OPENSSL_LIB: process.env.XCHAIN_OPENSSL_LIB || join(root, '.runtime/lib/libcrypto.3.dylib')
};
const nodeBin = process.env.XCHAIN_BIN || join(root, '.runtime/node/src/bitcoind');
const market = 'market/community';
try {
  for (const name of ['src','demo','rc2','index.html','package.json','verify-rc2.cjs','verify-mindpack.cjs','verify-workspace.cjs']) {
    cpSync(join(root, market, name), join(temp, market, name), { recursive: true });
  }
  for (const name of ['package.json','dist','examples/sample-asset-pack','public']) {
    cpSync(join(root, 'mindpack', name), join(temp, 'mindpack', name), { recursive: true });
  }
  symlinkSync(join(root, 'mindpack/node_modules'), join(temp, 'mindpack/node_modules'), 'dir');
  for (const name of [market + '/verify-mindpack.cjs', market + '/src/handoff.js', market + '/src/workspace.js',
    'mindpack/dist/web/server.js', 'mindpack/dist/web/ui.js', 'mindpack/public/workspace.js']) {
    const path = join(temp, name);
    const source = readFileSync(path, 'utf8');
    assert.match(source, /\b4789\b/);
    const copy = source.replace(/\b4178\b/g, '4496').replace(/\b4789\b/g, '4497');
    assert.doesNotMatch(copy, /\b(4178|4789)\b/);
    writeFileSync(path, copy);
  }
  writeFileSync(summary, 'scenario\texit_code\tseconds\tbytes\tfingerprint\n');
  const fingerprints = [];
  for (const scenario of ['webrtc','mock-cloud']) {
    const log = join(out, scenario + '.log');
    const fd = openSync(log, 'w');
    const start = Date.now();
    const args = [join(temp,market,'verify-mindpack.cjs'), nodeBin, join(temp,'mindpack')];
    if (scenario === 'mock-cloud') args.push('--cloud');
    console.log('Running', scenario, 'on loopback 4496 / 4497');
    const result = spawnSync(process.execPath, args, { cwd: temp, env, stdio: ['ignore', fd, fd] });
    closeSync(fd);
    const report = readFileSync(log, 'utf8').match(/^RC2 浏览器通过 (\{.*\})$/m);
    const data = report ? JSON.parse(report[1]) : {};
    const ok = result.status === 0 && data.cloud === (scenario === 'mock-cloud') && data.lock && data.claim && data.review;
    if (!ok) process.exitCode = 1;
    else fingerprints.push(data.fingerprint);
    const record = [scenario, result.status ?? result.signal ?? 'ERROR', ((Date.now()-start)/1000).toFixed(1),
      data.size || '-', data.fingerprint || '-'].join('\t');
    appendFileSync(summary, record+'\n');
    console.log(record);
  }
  assert.equal(fingerprints.length, 2, 'Review handoff logs');
  assert.equal(fingerprints[0], fingerprints[1], 'The two delivery methods must preserve the same ZIP');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
