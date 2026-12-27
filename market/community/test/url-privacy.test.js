import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchFile, readFile } from '../src/source.js';
import { prepare } from '../src/community.js';
import { saveLocalFile, sellerId, readSecret, checkedFile } from '../src/vault.js';

test('网盘和开放仓库直链只用于取文件，挂单、文件密文解密结果及密钥信息均不附加来源地址', async t => {
  const raw = '门店,销售额\r\n甲,19\r\n';
  t.mock.method(globalThis, 'fetch', async () => new Response(raw));
  // 只替代浏览器存储，使用真实的文件加密、密钥包裹、解密与验指纹流程。
  const files = new Map();
  const db = { transaction() {
    const tx = { objectStore: () => ({ put: (value, id) => files.set(id, value) }) };
    queueMicrotask(() => tx.oncomplete());
    return tx;
  } };
  globalThis.indexedDB = { open() {
    const req = { result: db };
    queueMicrotask(() => req.onsuccess());
    return req;
  } };
  t.after(() => { delete globalThis.indexedDB; });

  const did = 'seller';
  for (const kind of ['cloud', 'repo']) {
    const url = `https://${kind}.example.org/private/source-${kind}.csv?signature=SECRET`;
    const file = await fetchFile(kind, url);
    const { fingerprint } = await readFile(file);
    const fields = { actor: did, fingerprint, title: '月报', level: 'raw', summary: '每月销售', url };
    const { asset } = prepare({ did, assets: [] }, { ...fields, type: 'asset' });
    const listing = prepare({ did, assets: [asset] }, { ...fields, type: 'list',
      price: '100', license: 'use', mode: 'bundle', delivery: 'key' });
    await saveLocalFile(file, fingerprint, did);
    const id = sellerId(did, fingerprint);
    const packet = files.get(id);
    const secret = await readSecret(id, packet);
    assert.deepEqual(secret, { key: secret.key, ext: 'csv' });
    assert.doesNotMatch(JSON.stringify({ asset, listing, id, packet }), /example\.org|private|source-|SECRET/);
    const delivered = await checkedFile(packet, secret, fingerprint);
    assert.equal(delivered.name, 'data.csv');
    assert.equal(await delivered.text(), raw);
  }
  assert.equal(files.size, 1);
});
