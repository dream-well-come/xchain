// Rebuild both unmodified upstream targets before applying our unified team overlay.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { communityOrigin } from '../wallet/integration/origins.mjs';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const wallet = join(root, 'wallet');
const site = communityOrigin(process.argv.slice(2));
const seed = process.argv[2] === '--seed';
const base = process.env.WEB3AI_WALLET_OUTPUT
const outputRoot = base ? (site
  ? join(base, process.argv[2] === '--seed' ? 'seed-wallet' : 'community-wallet', new URL(site).hostname)
  : join(base, 'default/wallet')) : site ? join(root, '.stage', seed ? 'seed-wallet' : 'community-wallet', new URL(site).hostname) : wallet;
const sites = seed ? [site] : ['http://127.0.0.1:4178', ...(site ? [site] : [])];
const extension = join(wallet, 'upstream/extension');
const keys = JSON.parse(await readFile(join(wallet, 'extension-keys.json'), 'utf8'));
const version = '2.1.0';
const builds = {};
const digest = value => createHash('sha256').update(value).digest('hex');
const targets = [
  ['isolated', 24971, 'dist'],
  ['follower', 24972, 'dist-team'],
  ['team', 24972, 'dist-unified'],
]
const ids = new Set(['ihpkbjialaeinjjmineoaipgfkjbgall']); // Reserved for V0.8.
const tools = join(extension, 'node_modules');
const stage = await mkdtemp(join(extension, '.web3ai-wallet-'));
try {
  // Never include other local files (e.g. a Vite .env file or extra public assets).
  const sums = await readFile(join(wallet, 'upstream.sha256'));
  assert.equal(digest(sums), 'adfaec2d9b364a376cd090d277e6da853a578ff145cf8f6708f1ed27f4b2aee9');
  for (const line of sums.toString().trimEnd().split('\n')) {
    const [hash, path] = line.split('  ');
    if (!path.startsWith('wallet/upstream/extension/')) continue;
    const data = await readFile(join(root, path));
    assert.equal(digest(data), hash, 'Wallet source mismatch: ' + path);
    const dest = join(stage, path.slice('wallet/upstream/extension/'.length));
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, data);
  }
  const pkg = JSON.parse(await readFile(join(stage, 'package.json'), 'utf8'));
  assert.equal(pkg.version, version);
  execFileSync(process.execPath, [join(tools, 'typescript/bin/tsc'), '--noEmit'], { cwd: stage, stdio: 'inherit' });
  for (const [mode, port, dir] of targets) {
    const merged = mode === 'team'
    if (merged) {
      const overlay = join(wallet, 'merged')
      execFileSync('patch', ['-p1', '-F0', '-i', join(overlay, 'team.patch')], { cwd:stage, stdio:'inherit' })
      for (const file of ['routes.ts', 'merged.css', 'refund.ts', 'nodes.ts', 'checkout.ts', 'order-ticket.ts', 'recovery.ts', 'recovery.html', 'refund-ticket.ts', 'refund.html', 'vite.config.ts']) {
        await writeFile(join(stage, file === 'vite.config.ts' || file.endsWith('.html') ? '' : 'src', file), await readFile(join(overlay, file)))
      }
      if (seed) {
        execFileSync('patch', ['-p1', '-F0', '-i', join(overlay, 'seed.patch')], { cwd:stage, stdio:'inherit' })
        await writeFile(join(stage, 'src/site.ts'), 'export const market = ' + JSON.stringify(site) + '\n')
      } else if (site) await appendFile(join(stage, 'src/routes.ts'), '\ncommunities.push(' + JSON.stringify(site) + ')\n')
      execFileSync('patch', ['-p1', '-F0', '-i', join(overlay, 'refund.patch')], { cwd:stage, stdio:'inherit' })
      execFileSync('patch', ['-p1', '-F0', '-i', join(overlay, 'recovery.patch')], { cwd:stage, stdio:'inherit' })
      execFileSync('patch', ['-p1', '-F0', '-i', join(overlay, 'checkout.patch')], { cwd:stage, stdio:'inherit' })
      const delivery = join(stage,'src/delivery')
      await mkdir(delivery)
      for (const name of ['vault','source','fingerprint','dataset-members','file-format','file-progress','sha256','open-delivery']) {
        await writeFile(join(delivery,name+'.js'), await readFile(join(root,'market/community/src',name+'.js')))
      }
      execFileSync(process.execPath, [join(tools, 'typescript/bin/tsc'), '--noEmit'], { cwd:stage, stdio:'inherit' })
    }
    const release = merged ? '2.2.7' : version
    const origin = 'http://127.0.0.1:' + port;
    const output = join(stage, dir);
    execFileSync(process.execPath, [join(tools, 'vite/bin/vite.js'), 'build'], {
      cwd: stage, stdio: 'inherit',
      env: { ...process.env, NODE_ENV:'production', WALLET_ORIGIN:origin, FAUCET_ORIGIN:'' },
    });
    const manifestPath = join(output, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.equal(manifest.version, release);
    assert.equal(manifest.manifest_version, 3);
    assert.deepEqual(manifest.permissions, ['storage']);
    const expected = merged ? [sites[0], 'https://wallet.xchain-team.workers.dev', origin] : [origin]
    assert.deepEqual(manifest.optional_host_permissions, merged ? ['https://*/*'] : undefined);
    assert.deepEqual(manifest.host_permissions, expected.map(v => v + '/*'));
    assert.deepEqual(manifest.externally_connectable, {
      matches: merged ? sites.map(v => v + '/*') : ['http://127.0.0.1:4178/*', 'http://127.0.0.1:4179/*'],
    });
    const variant = site ? '-' + digest(sites.join(',')).slice(0,12) : ''
    const worker = merged ? 'protocol-unified-' + release + variant + '.js' : 'protocol-worker.js'
    assert.deepEqual(manifest.background, { service_worker: worker, type: 'module' });
    assert.deepEqual(manifest.content_security_policy.extension_pages.split(';').map(s => s.trim())
      .filter(s => s.startsWith('connect-src')), ['connect-src ' + expected.join(' ') + (merged ? ' https:' : '')]);
    const publicKey = keys[mode === 'isolated' ? 'isolated' : 'team']
    const key = Buffer.from(publicKey, 'base64');
    const pub = createPublicKey({ key, format: 'der', type: 'spki' });
    assert.equal(pub.asymmetricKeyType, 'rsa');
    assert.deepEqual(pub.export({ format:'der', type:'spki' }), key);
    const id = digest(key).slice(0, 32).replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
    if (merged) assert.equal(id, builds.follower.id, 'Team upgrade must retain its follower ID')
    else assert.ok(!ids.has(id), 'Wallet extension ID collision');
    ids.add(id);
    manifest.key = publicKey;
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    const file = 'Web3AI-xChain-Chrome-' + release + '-' + (merged ? 'unified' : mode === 'follower' ? 'team' : mode) + '.zip';
    const files = (await readdir(output, { recursive:true })).filter(f => f !== 'assets').sort();
    if (merged) {
      assert.ok(files.includes('refund.html') && files.includes('recovery.html'))
      const sha = await readFile(join(stage,'src/delivery/sha256.js'),'utf8')
      const notice = sha.match(/^\/\*([\s\S]*?)\*\//)?.[1]
      assert.ok(notice?.includes('Copyright Fedor Indutny'))
      await appendFile(join(output,'THIRD_PARTY_NOTICES.txt'),'\n' + notice)
    }
    for (const required of ['index.html', 'protocol.html', worker, 'THIRD_PARTY_NOTICES.txt']) {
      assert.ok(files.includes(required), 'Missing asset: ' + required);
    }
    execFileSync('python3', ['-IB', '-c', `
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED
from pathlib import Path
import sys
with ZipFile(sys.argv[1], 'w') as z:
    for name in sys.argv[2:]:
        item = ZipInfo(name, (2026,12,26,0,0,0))
        item.create_system = 3
        item.external_attr = 0o100644 << 16
        z.writestr(item, Path(name).read_bytes(), compress_type=ZIP_DEFLATED)
with ZipFile(sys.argv[1]) as z:
    assert z.namelist() == sys.argv[2:]
    assert all(z.read(n) == Path(n).read_bytes() for n in z.namelist())
`, join(stage, file), ...files], { cwd: output });
    const sha256 = digest(await readFile(join(stage, file)));
    await writeFile(join(stage, file + '.sha256'), sha256 + '  ' + file + '\n');
    builds[mode] = { id, sha256, file };
    console.log(mode, expected.join(' + '), id, sha256);
  }
  if (site || base) await mkdir(outputRoot, { recursive:true });
  for (const [mode, {file}] of Object.entries(builds)) {
    if (site && mode !== 'team') continue;
    const dir = targets.find(([name]) => name === mode)[2];
    // Replace only generated outputs, leaving the working extension directory
    // in place until the next build passes every check above.
    try { await rename(join(outputRoot, dir), join(stage, dir + '-previous')); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    await rename(join(stage, dir), join(outputRoot, dir));
    for (const name of [file, file + '.sha256']) await rename(join(stage, name), join(outputRoot, name));
  }
  if (seed) {
    await writeFile(join(stage, 'release.json'), JSON.stringify({...builds.team, origin:site}, null, 2) + '\n');
    await rename(join(stage, 'release.json'), join(outputRoot, 'release.json'));
  }
  if (site) console.log('Custom wallet:', site, outputRoot);
  else await writeFile(join(root, 'market/community/src/wallet-release.js'),
    '// Generated by scripts/build-wallet.mjs\nexport const walletBuilds = ' + JSON.stringify(builds, null, 2) + ';\n' +
    '// Compatibility for the archived V0.8 wallet. Do not route old requests to v2.1.\n' +
    'export const extensionId = "ihpkbjialaeinjjmineoaipgfkjbgall";\n' +
    'export const zipSHA256 = "511bf8a7602d6ac898e370432220ed5c74746293c42027f5d654f73f280a4a19";\n');
} finally {
  await rm(stage, { recursive: true, force: true });
}
