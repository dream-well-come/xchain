import { compile, createFileManager } from '@noir-lang/noir_wasm';
import { build } from 'esbuild';
import { readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { checkedBytes } from './verify.mjs';

const dir = 'dist';
const crs = process.env.CRS_DIR || '../../market/community/proof';
mkdirSync(dir, { recursive: true });
for (const name of ['g1.dat', 'g2.dat']) {
  writeFileSync(dir + '/' + name, checkedBytes(crs, name));
}

assert.deepEqual(readFileSync('key/src/link.nr'), readFileSync('full/src/link.nr'), 'link.nr must match');
for (const mode of ['key', 'full']) {
  const { program } = await compile(createFileManager(resolve(mode)));
  writeFileSync(mode + '.json', JSON.stringify({ abi: program.abi, bytecode: program.bytecode }));
}

const bb = 'node_modules/@aztec/bb.js/dest/browser/barretenberg_wasm/';
const wasm = readFileSync(bb + 'fetch_code/browser/barretenberg.js', 'utf8').split('base64,')[1].split('"')[0];
writeFileSync(dir + '/bb.wasm', gunzipSync(Buffer.from(wasm, 'base64')));
copyFileSync('node_modules/@noir-lang/acvm_js/web/acvm_js_bg.wasm', dir + '/acvm.wasm');
copyFileSync('node_modules/@noir-lang/noirc_abi/web/noirc_abi_wasm_bg.wasm', dir + '/abi.wasm');

const options = {
  inject: ['./shim.mjs'], bundle: true, minify: true, format: 'esm', platform: 'browser', target: 'es2022',
  plugins: [{
    name: 'local-parameters',
    setup(b) {
      b.onResolve({ filter: /\/crs\/index\.js$/ }, () => ({ path: resolve('crs.mjs') }));
      b.onResolve({ filter: /barretenberg(-threads)?\.js$/ }, args =>
        args.importer.includes('/fetch_code/') ? { path: args.path, external: true } : null);
    }
  }]
};
await build({ ...options, entryPoints: [bb + 'barretenberg_wasm_main/factory/browser/main.worker.js'], outfile: dir + '/main.worker.js' });
await build({ ...options, entryPoints: ['browser.mjs'], outfile: dir + '/browser.js' });
