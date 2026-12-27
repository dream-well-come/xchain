import assert from 'node:assert/strict';
import test from 'node:test';
import { mindPackLink, mindPackOrigin } from '../src/mindpack-entry.js';

test('MindPack 入口和草稿回传使用同一对本机来源，独立窗口不继承 opener', () => {
  for (const [market, tool] of [[4173,4789], [4178,4789], [4179,4788], [4197,4797]]) {
    const origin = 'http://127.0.0.1:' + market;
    const link = mindPackLink(origin);
    assert.equal(mindPackOrigin(origin), 'http://127.0.0.1:' + tool);
    assert.ok(link.includes('href="' + mindPackOrigin(origin) + '/"'));
    assert.match(link, /target="_blank" rel="noopener noreferrer"/);
    assert.match(link, />MindPack</);
    assert.doesNotMatch(link, /[?#]/);
  }
});

test('未配对来源不展示 MindPack 入口，不允许跨端口回传', () => {
  for (const origin of [
    'http://localhost:4179', 'http://127.0.0.1:4788', 'https://127.0.0.1:4179',
    'http://127.0.0.1:4179.example.test', 'http://127.0.0.1:4179?port=4197', 'null',
  ]) {
    assert.equal(mindPackOrigin(origin),'');
    assert.equal(mindPackLink(origin),'');
  }
});
