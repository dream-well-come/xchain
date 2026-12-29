import test from 'node:test';
import assert from 'node:assert/strict';
import { createConnection, testConnection } from '../src/connection.js';

const endpoint = 'https://models.example.org';
const modelId = 'seller/model-v1';
const messages = [{ role: 'system', content: '规则' }, { role: 'user', content: '样本' }];
const schema = { type: 'object', properties: { result: { type: 'string' } }, required: ['result'] };
const connect = patch => createConnection({ endpoint, modelId, ...patch });
const response = content => Response.json({ choices: [{ message: { content } }] });

test('根地址和完整地址规范化，HTTP 只允许回环。拒绝地址中附带凭据、参数、站内请求及错误配置', t => {
  globalThis.location = new URL('https://community.example.org/');
  t.after(() => { delete globalThis.location; });
  for (const url of [endpoint, endpoint + '/v1/', endpoint + '/v1/chat/completions/']) {
    const c = connect({ endpoint: url });
    assert.equal(c.local, false);
    assert.equal(c.endpoint, endpoint + '/v1/chat/completions');
  }
  assert.equal(connect({ endpoint: endpoint + '/tenant/v1' }).endpoint, endpoint + '/tenant/v1/chat/completions');
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    for (const path of ['', '/api', '/api/chat/']) {
      const origin = 'http://' + host + ':23456';
      const c = connect({ endpoint: origin + path, protocol: 'ollama' });
      assert.equal(c.local, true);
      assert.equal(c.endpoint, origin + '/api/chat');
    }
  }
  for (const url of ['', 'data:,test', 'file:///secret', 'models.example.org', 'http://localhost.example.org',
    'http://192.168.0.1', 'http://example.org', 'https://me:pass@example.org', endpoint + '?key=secret',
    endpoint + '#x', endpoint + '?', endpoint + '/api/chat', globalThis.location.origin + '/api/community']) {
    assert.throws(() => connect({ endpoint: url }));
  }
  for (const patch of [{ protocol: 'other' }, { modelId: ' ' }, { apiKey: 'key\nother' },
    { protocol: 'ollama', endpoint: endpoint + '/chat/completions' }]) assert.throws(() => connect(patch));
});

test('线上兼容接口只向指定端点发送 Bearer 密钥，传递 Schema 提示，不改变原始消息', async t => {
  const c = connect({ apiKey: 'test-key' });
  assert.doesNotMatch(JSON.stringify(c), /test-key|apiKey/);
  const call = t.mock.method(globalThis, 'fetch', async () => response('{"result":"合格"}'));
  const result = await c.generate({ model: 'other', messages, schema });
  assert.deepEqual(result, { result: '合格' });
  const [url, req] = call.mock.calls[0].arguments;
  assert.equal(url, c.endpoint);
  assert.equal(req.headers.Authorization, 'Bearer test-key');
  assert.equal(req.credentials, 'omit');
  assert.equal(req.redirect, 'error');
  assert.equal(req.referrerPolicy, 'no-referrer');
  assert.doesNotMatch(req.body, /test-key/);
  const data = JSON.parse(req.body);
  assert.equal(data.model, modelId);
  assert.equal(data.response_format.type, 'json_object');
  assert.ok(data.messages[0].content.endsWith(JSON.stringify(schema)));
  assert.equal(messages[0].content, '规则');
});

test('严格 Schema 模式和原生 Ollama 保持本地模型输入格式，可省略密钥', async t => {
  const message = { content: '{"result":"合格"}' };
  const call = t.mock.method(globalThis, 'fetch', async () => Response.json({ message, choices: [{ message }] }));
  for (const protocol of ['schema', 'ollama']) {
    const c = connect({ protocol, endpoint: 'http://127.0.0.1:18081/' });
    assert.deepEqual(await c.generate({ messages, schema }), { result: '合格' });
    const [, req] = call.mock.calls.at(-1).arguments;
    assert.equal(req.headers.Authorization, undefined);
    const data = JSON.parse(req.body);
    assert.equal(data.stream, false);
    assert.deepEqual(data.messages, messages);
    if (protocol === 'ollama') assert.deepEqual(data.format, schema);
    else assert.deepEqual(data.response_format.json_schema, { name: 'report', strict: true, schema });
  }
});

test('OpenAI 和 Ollama 的长度截断、损坏 JSON、连接中断与访问失败分别提示，不显示回复原文', async t => {
  const fetch = t.mock.method(globalThis, 'fetch');
  const message = { content: '{"result":"PRIVATE' };
  for (const [protocol, response, expected] of [
    ['schema', Response.json({ choices: [{ finish_reason: 'length', message }] }), /被截断/],
    ['ollama', Response.json({ done_reason: 'length', message }), /被截断/],
    ['schema', Response.json({ choices: [{ finish_reason: 'stop', message }] }), /JSON 格式/],
    ['schema', new Response(new ReadableStream({ start(c) { c.error(new Error('PRIVATE')); } })), /连接中断/],
    ['schema', new Response('PRIVATE', { status: 503 }), /HTTP 503/],
  ]) {
    fetch.mock.mockImplementation(() => response);
    await assert.rejects(connect({ protocol }).generate({ messages, schema }), error =>
      expected.test(error.message) && !error.message.includes('PRIVATE'));
  }
});

test('连接测试只发送固定指令，要求严格的成功对象，超长、异常与未授权响应不泄露原文', async t => {
  const c = connect({ apiKey: 'test-key' });
  let result;
  const fetch = t.mock.method(globalThis, 'fetch', async () => result);
  result = response('{"ok":true}');
  assert.equal(await testConnection(c), true);
  const [, req] = fetch.mock.calls[0].arguments;
  assert.doesNotMatch(req.body, /test-key|样本|did:|sha256:/);
  assert.equal(JSON.parse(req.body).messages.at(-1).content, '只返回 JSON 对象 {"ok":true}');
  for (result of [new Response('test-key', { status: 401 }), new Response('test-key', { status: 500 }),
    new Response('test-key'), response('test-key'), response('{"ok":false}'), response('{"ok":true,"tag":"test-key"}'),
    response('[]'), response(' '.repeat(8192) + '{"ok":true}'),
    Response.json({ padding: ' '.repeat(65536), choices: [{ message: { content: '{"ok":true}' } }] })]) {
    await assert.rejects(testConnection(c), e => /模型/.test(e.message) && !e.message.includes('test-key'));
  }
  fetch.mock.mockImplementation(() => { throw new Error('test-key'); });
  await assert.rejects(testConnection(c), /无法连接模型服务/);
  const count = fetch.mock.callCount();
  await assert.rejects(testConnection(c, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), count);
});
