import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, mkdtemp, readdir, rm, cp, unlink } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const extension = join(root, 'wallet/upstream/extension');
const esbuild = createRequire(join(extension,'package.json'))('esbuild');
const wallet = join(root, 'wallet');
const source = join(wallet, 'vendor/xChain-Chrome-Team.zip');
const dist = join(wallet, 'dist');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const original = '0810a66c227fe2c54acb90a1eb27f98a2a9e361f55be713c53b856db26608481';
const core = 'assets/index-7UwuSrDJ.js';
assert.equal(digest(await readFile(source)), original, 'Wallet release ZIP mismatch');
assert.equal(digest(await readFile(join(wallet, 'vendor/INSTALL-zh-CN.md'))),
  '703eae4a81b5b94c1633de3086d74275b473d882f6e2ec7de1a69c6797d919d0');
const files = ['manifest.json','worker.js','index.html','THIRD_PARTY_NOTICES.txt',core,
  'assets/index-DQWz1E20.css',...[16,32,48,128].map(size => 'icon' + size + '.png')];
// Compile the pinned React project. The official release ZIP is a reference
// for reproducibility only. Never use it as a fallback for a failed build.
const tools = join(extension, 'node_modules');
const typecheck = project => execFileSync(process.execPath, [
  join(tools,'typescript/bin/tsc'), '--noEmit', '--project', project
], {cwd:extension, stdio:'inherit'});
typecheck(extension);
typecheck(join(wallet,'src','tsconfig.check.json'));
console.log('TypeScript OK · upstream React + Web3AI launcher · Node',process.version);
const stock = await mkdtemp(join(extension,'.web3ai-build-'));
const compiled = new Map();
try {
  execFileSync(process.execPath,[join(tools,'vite/bin/vite.js'),'build','--outDir',stock],{
    cwd:extension, stdio:'inherit',
    env:{...process.env, NODE_ENV:'production', WALLET_ORIGIN:'https://wallet.xchain-team.workers.dev',
      FAUCET_ORIGIN:'https://faucet.xchain-team.workers.dev'},
  });
  const actual = (await readdir(stock,{recursive:true})).filter(f=>f!=='assets').sort();
  assert.deepEqual(actual,[...files].sort(),'Unexpected Vite output');
  for (const name of files) {
    const data = await readFile(join(stock,name));
    const reference = execFileSync('unzip',['-p',source,'xChain-Chrome-Team-1.2.0/'+name]);
    assert.equal(digest(data),digest(reference),'Upstream release mismatch: '+name);
    compiled.set(name,data);
    console.log('MATCH',name,digest(data));
  }
} finally {
  await rm(stock,{recursive:true,force:true});
}
// Rebuild in a disposable copy. Preserve the upstream tree and the legacy
// encrypted draft format. A loopback transport is still on the team network.
assert.equal(digest(compiled.get(core)), 'b7d40d35eb5399e2c4b779c45d0a511d27d7e502c3b4b55f94850c2579977d92');
const local = await mkdtemp(join(extension,'.web3ai-loopback-'));
const bundle = 'assets/web3ai-wallet.js';
const integratedFiles = files.map(file => file===core ? bundle : file);
const combined = new Map();
try {
  for (const name of ['index.html','src','public','package.json','tsconfig.json','vite.config.ts']) {
    await cp(join(extension,name),join(local,name),{recursive:true});
  }
  execFileSync('patch',['-p1','-F','0','-i',join(wallet,'src/loopback.patch')],{cwd:local,stdio:'inherit'});
  execFileSync('patch',['-p1','-F','0','-i',join(wallet,'src/fund.patch')],{cwd:local,stdio:'inherit'});
  for (const name of ['proposal.ts','fund.ts','reservations.ts']) await cp(join(wallet,'src',name),join(local,'src',name));
  typecheck(local);
  const fund = await esbuild.build({absWorkingDir:local,entryPoints:['src/fund.ts'],bundle:true,
    target:'chrome120',charset:'utf8',legalComments:'inline',write:false,minify:true,
    define:{__API__:JSON.stringify('http://127.0.0.1:24961'), __LAB__:'false'}});
  combined.set('assets/fund.js',fund.outputFiles[0].contents);
  combined.set('fund.html',await readFile(join(wallet,'src/fund.html')));
  combined.set('assets/fund.css',await readFile(join(wallet,'src/fund.css')));
  execFileSync(process.execPath,[join(tools,'vite/bin/vite.js'),'build'],{
    cwd:local,stdio:'inherit',env:{...process.env,NODE_ENV:'production'},
  });
  const staged = join(local,'dist');
  const actual = (await readdir(staged,{recursive:true})).filter(f=>f!=='assets').sort();
  assert.deepEqual(actual,[...integratedFiles].sort(),'Unexpected integrated Vite output');
  for (const name of integratedFiles) {
    const data = await readFile(join(staged,name));
    if (![bundle,'index.html','manifest.json'].includes(name)) assert.deepEqual(data,compiled.get(name));
    combined.set(name,data);
  }
} finally {
  await rm(local,{recursive:true,force:true});
}
integratedFiles.push('assets/fund.js','assets/fund.css','fund.html');
const bytes = name => combined.get(name);
const manifest = JSON.parse(bytes('manifest.json'));
assert.equal(manifest.version, '1.2.0');
assert.deepEqual(manifest.permissions, ['storage']);
assert.deepEqual(manifest.host_permissions, ['http://127.0.0.1/*']);
const policy = manifest.content_security_policy.extension_pages;
assert.deepEqual(policy.split(';').map(s=>s.trim()).filter(s=>s.startsWith('connect-src')),
                 ['connect-src http://127.0.0.1:24961']);
assert.ok(bytes(bundle).includes('59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6'));
assert.ok(!bytes(bundle).includes('faucet.xchain-team') && !bytes(bundle).includes('127.0.0.1:24962'));
assert.ok(bytes('index.html').includes(bundle));
const key = (await readFile(join(wallet, 'src/extension-id.pub'),'utf8')).trim();
const id = digest(Buffer.from(key, 'base64')).slice(0,32).replace(/./g, c => String.fromCharCode(97 + parseInt(c,16)));
Object.assign(manifest, {
  key, name: 'xChain 钱包 · Web3AI 联调版',
  externally_connectable: { matches: ['http://127.0.0.1/*'] },
});
manifest.action.default_title = 'Web3AI · xChain 钱包';
const build = async file => (await esbuild.build({absWorkingDir:root,entryPoints:[join(wallet,'src',file)], bundle:true,
  write:false, target:'chrome120', charset:'utf8', legalComments:'inline'})).outputFiles[0].text;
const launcher = await build('launch.ts'), theme = await build('theme.css');
await mkdir(join(dist,'assets'),{recursive:true});
for (const name of integratedFiles) {
  let data = bytes(name);
  if (name === 'manifest.json') data = JSON.stringify(manifest, null, 2) + '\n';
  if (name === 'index.html') data = data.toString().replace('</head>','<link rel="stylesheet" href="./assets/web3ai.css">\n  </head>');
  if (name === 'worker.js') data = data.toString() + '\n;\n' + launcher;
  await writeFile(join(dist,name),data);
}
await writeFile(join(dist,'assets/web3ai.css'),theme);
// Only remove the known, verified R8 build artifact when upgrading in-place.
try {
  const old = await readFile(join(dist,core));
  assert.deepEqual(old,compiled.get(core));
  await unlink(join(dist,core));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const allowed = [...integratedFiles,'assets/web3ai.css'].sort();
assert.deepEqual((await readdir(dist,{recursive:true})).filter(f=>f!=='assets').sort(),allowed);
const archive = join(wallet, 'Web3AI-xChain-Chrome-1.2.0.zip');
execFileSync('python3', ['-IB','-c', `
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED
from pathlib import Path
import sys
with ZipFile(sys.argv[1], 'w') as z:
    for name in sys.argv[2:]:
        item=ZipInfo('Web3AI-xChain-1.2.0/'+name,(2026,12,25,0,0,0))
        item.external_attr=0o100644 << 16
        z.writestr(item,Path(name).read_bytes(),compress_type=ZIP_DEFLATED)
`,archive,...allowed], {cwd:dist});
const sha = digest(await readFile(archive));
await writeFile(archive+'.sha256',sha+'  Web3AI-xChain-Chrome-1.2.0.zip\n');
await writeFile(join(root,'market/community/src/wallet-release.js'),
  '// Generated by scripts/build-wallet.mjs\nexport const extensionId = '+JSON.stringify(id)+';\nexport const zipSHA256 = '+JSON.stringify(sha)+';\n');
console.log('Chrome MV3', manifest.version,'esbuild',esbuild.version,'files',allowed.length,
  '\nVerified original ZIP',original,'\nVerified official JS',digest(compiled.get(core)),'\nR9 local team gateway JS',digest(bytes(bundle)),'\nExtension ID',id,'\nLocal ZIP',sha);
