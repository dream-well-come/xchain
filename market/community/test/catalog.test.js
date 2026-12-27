import test from 'node:test';
import assert from 'node:assert/strict';
import { publicMatches } from '../src/catalog.js';
import { catalog } from '../demo/catalog.js';
import { fingerprintOf } from '../src/fingerprint.js';

test('官方两个版本的 Iris 文件改名后仍按指纹匹配，只返回公开信息', () => {
  const [{ title, url, license, fingerprints }] = catalog;
  for (const fingerprint of fingerprints) {
    assert.deepEqual(publicMatches({ title: '个人整理表', fingerprint }, catalog),
      [{ title, url, license, exact: true }]);
  }
});

test('完整标题和别名仅提供同名线索，不能凭子串、摘要或错误指纹认定来源', () => {
  for (const title of ['ＵＣＩ Iris', 'iris数据集', '鸢尾花数据集']) {
    const matches = publicMatches({ title, fingerprint: 'sha256:' + 'f'.repeat(64) }, catalog);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].exact, false);
  }
  assert.deepEqual(publicMatches({ title: '鸢尾花种植气候', summary: 'UCI Iris' }, catalog), []);
  assert.deepEqual(publicMatches({ fingerprint: 'bad' }, [{ ...catalog[0], fingerprint: 'bad' }]), []);
  assert.deepEqual(publicMatches({ title: 'Iris' }), []);
});

test('本机比对优先返回实际字节命中的可信目录地址，丢弃危险链接', async () => {
  const fingerprint = await fingerprintOf(new Blob(['a,b\n1,2']));
  const entry = { fingerprint, title: '公开表格', url: 'https://data.example.org/1' };
  const asset = { title: 'Iris', fingerprint };
  assert.deepEqual(publicMatches(asset, [...catalog, entry]).map(x => [x.title, x.exact]), [['公开表格', true]]);
  for (const url of ['javascript:alert(1)', 'http://example.org', 'https://127.0.0.1', 'https://data.org/?token=test']) {
    assert.deepEqual(publicMatches(asset, [{ ...entry, url }]), []);
  }
});
