import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchFile, openAssessment, readFile } from '../src/source.js';
import { datasetFile, fingerprintOf } from '../src/fingerprint.js';

const MiB = 1024 * 1024;
const link = 'https://files.example.org/data.csv?signature=SECRET';

test('自动识别单个确定性 ZIP 并保留原件，其他 ZIP、显式单文件和流快照保留各自指纹', async () => {
  const zip = await datasetFile([new File(['内容'], '经验.md')]);
  const selected = new File([zip], 'mindpack-dataset-001.ZIP');
  const source = await readFile(selected);
  assert.equal(source.fingerprint, await fingerprintOf(zip, 'dataset-v1'));
  assert.equal(source.file, selected);
  assert.match(source.note, /整包/);
  for (const kind of ['sha256', 'stream-v1']) {
    assert.equal((await readFile(selected, kind)).fingerprint, await fingerprintOf(zip, kind));
  }
  const other = new File(['PK\x03\x04other'], 'other.zip');
  assert.equal((await readFile(other)).fingerprint, await fingerprintOf(other));
});

test('本地大文件保留完整流供评估，不一次读取或复制整包', async () => {
  const block = new Blob([new Uint8Array(MiB)]);
  const file = new File([...Array(32).fill(block), 'a'], 'large.csv');
  file.arrayBuffer = () => assert.fail('不应一次读取整个大文件');
  const data = await readFile(file);
  assert.equal(data.size, 32 * MiB + 1);
  assert.match(data.fingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.equal(data.file, file);
  assert.equal(data.note, undefined);
  assert.ok(!Object.keys(data).includes('file'));
  assert.equal(await data.file.slice(-1).text(), 'a');
  const pack = new File(['zip'], 'collection.zip');
  const dataset = await readFile(pack, 'dataset-v1');
  assert.equal(dataset.file, pack);
  assert.match(dataset.note, /逐份/);
  assert.ok(!('text' in data));
});

test('原始字节决定指纹，文本按 UTF-8 解码，文件名不影响指纹', async () => {
  const fingerprint = 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  assert.deepEqual(await readFile(new File(['abc'], 'A.CSV')), {
    fingerprint, name: 'A.CSV', size: 3, extension: 'csv', text: 'abc',
  });
  const image = await readFile(new File(['abc'], 'test.jpg'));
  assert.equal(image.fingerprint, fingerprint);
  assert.ok(image.note && !('text' in image));
  const bom = await readFile(new File(['\uFEFFabc'], 'B.txt'));
  assert.equal(bom.text, 'abc');
  assert.notEqual(bom.fingerprint, fingerprint);
  for (const extension of ['tsv', 'json', 'jsonl', 'md', 'log']) {
    const file = new File(['销售额\t门店\r\n'], 'a.' + extension);
    assert.equal((await readFile(file)).text, '销售额\t门店\r\n');
  }
});

test('拒绝空文件和超限文件，大文件按流处理，错误编码及二进制文件提示用户', async () => {
  await assert.rejects(readFile(new File([], 'empty')), /为空/);
  await assert.rejects(readFile({ size: 2 ** 31 + 1 }), /2 GiB/);
  const bytes = new Uint8Array(2 * MiB).fill(65);
  assert.equal((await readFile(new File([bytes], 'a.txt'))).text.length, bytes.length);
  const large = await readFile(new File([bytes, '1'], 'a.txt'));
  assert.equal(await large.file.slice(-1).text(), '1');
  assert.equal(large.text, undefined);
  for (const input of [[Uint8Array.of(255)], ['x\0y']]) {
    const data = await readFile(new File(input, 'a.txt'));
    assert.ok(data.note && !('text' in data));
    assert.match(data.fingerprint, /^sha256:[0-9a-f]{64}$/);
  }
});

test('仅请求公开 HTTPS 域名，拒绝凭据、IP、内网名称和未知来源', async t => {
  const fn = t.mock.method(globalThis, 'fetch', async () => new Response(''));
  for (const invalid of ['invalid', 'file:///a', 'http://example.org', 'https://foo:bar@example.org/',
    'https://127.1', 'https://2130706433', 'https://192.168.1.1', 'https://[::ffff:127.0.0.1]',
    'https://localhost.', 'https://test.localhost', 'https://nas.local', 'https://intranet']) {
    await assert.rejects(fetchFile('repo', invalid), /HTTPS/);
  }
  await assert.rejects(fetchFile('local', link), /来源/);
  assert.equal(fn.mock.callCount(), 0);
});

test('浏览器直连不传凭据和页面地址，GitHub 文件页转原始文件，文件名不带查询参数', async t => {
  const fn = t.mock.method(globalThis, 'fetch', async () => new Response('数据', {
    headers: { 'content-type': 'text/csv; charset=utf-8' },
  }));
  const file = await fetchFile('cloud', link + '#section');
  const [url, options] = fn.mock.calls[0].arguments;
  assert.equal(url.href, link);
  assert.equal(options.credentials, 'omit');
  assert.equal(options.referrerPolicy, 'no-referrer');
  assert.equal(options.redirect, 'error');
  assert.equal(file.name, 'data.csv');
  assert.equal(file.type, 'text/csv');
  assert.equal((await readFile(file)).text, '数据');
  const data = await fetchFile('repo', 'https://github.com/org/project/blob/main/data/a%20b.txt?raw=true');
  assert.equal(fn.mock.calls[1].arguments[0].href, 'https://raw.githubusercontent.com/org/project/main/data/a%20b.txt');
  assert.equal(data.name, 'a b.txt');
  const download = await fetchFile('cloud', 'https://files.example.org/download/SECRET?token=SECRET');
  assert.equal(download.name, 'download.csv');
  assert.equal((await readFile(download)).extension, 'csv');
});

test('拒绝 HTML、空响应、非完整响应、声明超限和下载过程中超限的文件', async t => {
  let cancelled = false;
  const bytes = new Uint8Array(MiB);
  const stream = new ReadableStream({ pull(c) { c.enqueue(bytes); }, cancel() { cancelled = true; } });
  const cases = [
    [new Response('login', { headers: { 'content-type': 'text/html; charset=utf-8' } }), /网页/],
    [new Response(' \n<!DOCTYPE html>'), /网页/],
    [new Response(''), /为空/],
    [new Response('abc', { status: 206 }), /失败/],
    [new Response('abc', { headers: { 'content-length': String(32 * MiB + 1) } }), /32 MiB/],
    [new Response(stream), /32 MiB/],
  ];
  const fn = t.mock.method(globalThis, 'fetch');
  for (const [response, message] of cases) {
    fn.mock.mockImplementation(async () => response);
    await assert.rejects(fetchFile('cloud', link), message);
  }
  assert.ok(cancelled);
});

test('网络错误和主动取消不透出来源 URL 或密钥', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error(link); });
  await assert.rejects(fetchFile('cloud', link), error => !error.message.includes('SECRET') && /读取失败/.test(error.message));
  await assert.rejects(fetchFile('cloud', link, AbortSignal.abort(link)), { name: 'AbortError', message: '已取消读取' });
});

test('链接基础评估用 Range 读取前缀，跨域未暴露总长度时也不得把前缀当作原件', async t => {
  const fn = t.mock.method(globalThis, 'fetch', async () => new Response('a,b', {
    status: 206, headers: { 'Content-Range': 'bytes 0-2/3000000000', 'Content-Length': '3' },
  }));
  const view = await openAssessment('repo', 'https://github.com/u/repo/blob/main/a.csv?key=SECRET#fragment');
  const [url, request] = fn.mock.calls[0].arguments;
  assert.equal(url.href, 'https://raw.githubusercontent.com/u/repo/main/a.csv');
  assert.equal(request.headers.Range, 'bytes=0-2097151');
  assert.equal(request.credentials, 'omit');
  assert.equal(request.redirect, 'error');
  assert.equal(request.referrerPolicy, 'no-referrer');
  assert.equal(view.extension, 'csv');
  assert.equal(view.partial, true);
  assert.equal(view.total, 3000000000);
  assert.equal(view.size, 3);
  assert.ok(!view.file);
  assert.equal(await new Response(view.stream).text(), 'a,b');
  assert.equal(await new Response(view.prefix.stream()).text(), 'a,b');

  fn.mock.mockImplementation(async () => new Response('a,b', { status: 206 }));
  assert.ok((await openAssessment('cloud', link)).partial);
  for (const range of ['bytes 1-3/4', 'bytes 0-1/3', 'bytes 0-9/3', 'invalid']) {
    fn.mock.mockImplementation(async () => new Response('a,b', { status: 206, headers: { 'Content-Range': range } }));
    await assert.rejects(openAssessment('cloud', link), /失败|未完成/);
  }
});

test('小文件完整响应可保留原件，忽略 Range 的大文件只收 2 MiB 并取消', async t => {
  const fn = t.mock.method(globalThis, 'fetch', async () => new Response('ok'));
  for (const response of [
    new Response('ok'),
    new Response('ok', { status: 206, headers: { 'Content-Range': 'bytes 0-1/2' } }),
  ]) {
    fn.mock.mockImplementation(async () => response);
    const view = await openAssessment('cloud', link);
    assert.equal(view.partial, false);
    assert.equal(view.total, 2);
    assert.equal(await view.file.text(), 'ok');
  }
  for (const headers of [{}, { 'content-length': String(40 * MiB) }]) {
    let reads = 0, cancelled = false;
    const chunk = new Uint8Array(MiB + 16).fill(97);
    fn.mock.mockImplementation(async () => new Response(new ReadableStream({
      pull(c) { reads++; c.enqueue(chunk); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }), { headers }));
    const view = await openAssessment('cloud', link);
    assert.ok(view.partial && !view.file && cancelled);
    assert.equal(view.prefix.size, 2 * MiB);
    assert.equal(reads, 2);
    assert.equal(view.total, headers['content-length'] ? 40 * MiB : undefined);
  }
});

test('完整评估按需流式读取无长度和大文件，超过 2 GiB 仍逐字节覆盖', async t => {
  let reads = 0;
  const block = new Uint8Array(MiB).fill(65);
  const fn = t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    pull(c) {
      if (++reads <= 2048) c.enqueue(block);
      else { c.enqueue(Uint8Array.of(90)); c.close(); }
    },
  }), { headers: { 'content-length': String(2 ** 31 + 1) } }));
  const data = await openAssessment('cloud', link, { full: true });
  assert.ok(reads < 4);
  assert.equal(data.partial, false);
  assert.equal(data.total, 2 ** 31 + 1);
  assert.ok(!data.file && !data.prefix);
  assert.ok(!fn.mock.calls[0].arguments[1].headers.Range);
  let size = 0, tail;
  for await (const chunk of data.stream) {
    size += chunk.byteLength;
    tail = chunk.at(-1);
  }
  assert.equal(size, data.total);
  assert.equal(tail, 90);
  fn.mock.mockImplementation(async () => new Response('原文', { headers: { 'Content-Type': 'application/x-ndjson' } }));
  const unknown = await openAssessment('cloud', 'https://example.org/download?id=SECRET', { full: true });
  assert.equal(unknown.extension, 'ndjson');
  assert.equal(unknown.total, undefined);
  assert.equal(await new Response(unknown.stream).text(), '原文');
});

test('完整评估拒绝 HTML、206、长度错误和半途失败，不泄露链接，支持取消等待中的读取', async t => {
  const fn = t.mock.method(globalThis, 'fetch');
  const run = async signal => {
    const { stream } = await openAssessment('cloud', link, { full: true, signal });
    await new Response(stream).text();
  };
  for (const response of [
    new Response('<html>分享页</html>'),
    new Response('登陆', { headers: { 'Content-Type': 'text/html' } }),
    new Response('abc', { status: 206 }),
    new Response('abc', { headers: { 'Content-Range': 'bytes 0-2/33' } }),
    new Response('a'.repeat(1024), { headers: { 'Content-Length': '1088' } }),
    new Response('abcd', { headers: { 'Content-Length': '3' } }),
    new Response(''),
    new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(512)); }, pull(c) { c.error(new Error(link)); } })),
  ]) {
    fn.mock.mockImplementation(async () => response);
    await assert.rejects(run(), e => !e.message.includes('SECRET') && /网页|失败|为空|未完成/.test(e.message));
  }
  let cancelled = false;
  const gate = Promise.withResolvers();
  fn.mock.mockImplementation(async () => new Response(new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(512)); },
    pull() { gate.resolve(); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 })));
  const task = new AbortController();
  const pending = run(task.signal);
  await gate.promise;
  task.abort(link);
  await assert.rejects(pending, { name: 'AbortError', message: '已取消读取' });
  assert.ok(cancelled);
});

test('完整读取按网络等待计时，允许模型处理时间超过 30 秒，空闲超时会停止下载', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stalled = Promise.withResolvers();
  let stopped = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(512)); },
    pull() { stalled.resolve(); },
    cancel() { stopped = true; },
  }, { highWaterMark: 0 })));
  const { stream } = await openAssessment('cloud', link, { full: true });
  t.mock.timers.tick(40000);
  const reader = stream.getReader();
  assert.equal((await reader.read()).value.byteLength, 512);
  const pending = reader.read();
  await stalled.promise;
  t.mock.timers.tick(30001);
  await assert.rejects(pending, /读取失败/);
  assert.ok(stopped);
});

test('跨域压缩的响应已由浏览器解码，不将压缩长度误作解压后的长度', async t => {
  const fn = t.mock.method(globalThis, 'fetch');
  for (const hidden of [true, false]) {
    const headers = { 'Content-Length': '60' };
    if (!hidden) headers['Content-Encoding'] = 'gzip';
    const response = new Response('test'.repeat(1000), { headers });
    Object.defineProperty(response, 'type', { value: 'cors' });
    fn.mock.mockImplementation(async () => response);
    const { stream, total } = await openAssessment('cloud', link, { full: true });
    assert.equal(total, undefined);
    assert.equal((await new Response(stream).arrayBuffer()).byteLength, 4000);
  }
});
