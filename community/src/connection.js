// 只向界面传递由本机生成的错误，不回显服务端内容、地址、原始异常或凭据。
export class ModelError extends Error {}
export const modelMessage = error => error instanceof ModelError ? error.message : '模型请求异常，请检查服务和接口设置';

// 限制响应包本身和其中的生成文本。
async function resultOf(response, ollama) {
  const limit = 65536;
  const reader = response.body?.getReader();
  if (!reader) throw new ModelError('模型回复为空');
  let length = 0;
  const chunks = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel();
      throw new ModelError('模型响应超过 64 KiB，请缩短输出');
    }
    chunks.push(value);
  }
  const body = JSON.parse(await new Blob(chunks).text());
  const choice = ollama ? body : body?.choices?.[0];
  if ((ollama ? choice?.done_reason : choice?.finish_reason) === 'length') {
    throw new ModelError('模型输出达到长度上限，回复被截断。请减少候选或评估项');
  }
  const text = choice?.message?.content;
  if (typeof text !== 'string') throw new ModelError('模型回复缺少文本字段，请检查所选协议');
  if (text.length > 8192) throw new ModelError('模型输出超过 8192 字符，请减少候选或评估项');
  const result = JSON.parse(text);
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new ModelError('模型回复应为 JSON 对象');
  return result;
}

export let modelOrigins;
export function configureModelOrigins(origins) {
  if (!Array.isArray(origins) || origins.some(o => !o.startsWith('https://') || new URL(o).origin !== o))
    throw Error('模型来源配置无效');
  modelOrigins = Object.freeze([...origins]);
}

export function createConnection({ endpoint, modelId, apiKey = '', protocol = 'openai' }) {
  if (!['openai', 'schema', 'ollama'].includes(protocol)) throw new Error('请选择受支持的模型协议');
  const raw = typeof endpoint === 'string' ? endpoint.trim() : '';
  const url = URL.parse(raw);
  if (!url || !/^https?:\/\/[^/]/i.test(raw) || /[\\?#\s]/.test(raw) ||
      url.username || url.password || /^https?:\/\/[^/]*@/i.test(raw)) {
    throw new Error('请填写完整的服务地址，不可包含账号、口令、查询参数或片段');
  }
  if (modelOrigins && !modelOrigins.includes(url.origin)) throw new Error('本站未开放此模型地址');
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!local && url.protocol !== 'https:') throw new Error('线上服务须用 HTTPS，HTTP 仅允许本机回环地址');
  if (url.origin === globalThis.location?.origin) throw new Error('请使用独立于社区站点的模型服务地址');
  const ollama = protocol === 'ollama';
  const path = url.pathname.replace(/\/+$/, '');
  if (ollama ? path.endsWith('/chat/completions') : path.endsWith('/api/chat')) {
    throw new Error('请核对模型协议与接口路径');
  }
  const suffix = ollama ? '/api/chat' : '/chat/completions';
  const base = ollama ? path.replace(/\/api$/, '') : path || '/v1';
  url.pathname = path.endsWith(suffix) ? path : base + suffix;
  if (typeof modelId !== 'string' || !modelId.trim() || modelId.length > 256 || /[\u0000-\u001f]/.test(modelId)) {
    throw new Error('请填写模型名称，限 256 字');
  }
  modelId = modelId.trim();
  if (typeof apiKey !== 'string' || !/^[!-~]*$/.test(apiKey.trim())) throw new Error('请核对 API 密钥格式');
  apiKey = apiKey.trim();

  // 密钥只在此闭包中保留，请求参数不能覆盖用户指定的模型、目标地址或协议。
  async function generate({ messages, schema, signal }) {
    const params = ollama ? { format: schema, options: { temperature: 0, num_predict: 700 } } : {
      temperature: 0, max_tokens: 700,
      response_format: protocol === 'openai' ? { type: 'json_object' }
        : { type: 'json_schema', json_schema: { name: 'report', strict: true, schema } },
    };
    if (protocol === 'openai') {
      const prompt = '仅返回符合下列 JSON Schema 的 JSON 对象。\n' + JSON.stringify(schema);
      const system = messages[0]?.role === 'system';
      messages = [{ role: 'system', content: (system ? messages[0].content + '\n' : '') + prompt },
        ...messages.slice(system ? 1 : 0)];
    }
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
    let response;
    try {
      signal?.throwIfAborted();
      response = await fetch(url.href, {
        method: 'POST', headers, signal, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
        body: JSON.stringify({ model: modelId, ...params, messages, stream: false }),
      });
      if (response.ok) {
        const result = await resultOf(response, ollama);
        signal?.throwIfAborted();
        return result;
      }
    } catch (error) {
      if (signal?.aborted) {
        if (signal.reason?.name === 'TimeoutError') throw new ModelError('模型服务响应超时');
        throw new DOMException('已取消模型请求', 'AbortError');
      }
      if (error instanceof ModelError) throw error;
      if (error?.name === 'AbortError') throw new ModelError('模型请求被中止');
      if (error instanceof SyntaxError) throw new ModelError('模型响应不符合 JSON 格式，请检查所选协议');
      if (response) throw new ModelError('读取模型回复时连接中断，请检查服务状态');
      throw new ModelError('无法连接模型服务，请检查地址、网络与跨域权限');
    }
    if ([401, 403].includes(response.status)) throw new ModelError('模型服务拒绝访问，请核对密钥和权限');
    throw new ModelError('模型请求失败（HTTP ' + response.status + '），请核对地址、协议和模型名称');
  }
  // 评估和广场只接收生成函数，无需获得服务地址或密钥就能区分本机推理。
  Object.defineProperty(generate, 'local', { value: local });
  return Object.freeze({ endpoint: url.href, modelId, protocol, local, generate });
}

export async function testConnection(connection, signal) {
  const timeout = AbortSignal.timeout(30000);
  const result = await connection.generate({
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    messages: [{ role: 'user', content: '只返回 JSON 对象 {"ok":true}' }],
    schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
  });
  if (result.ok !== true || Object.keys(result).length !== 1) throw new Error('模型未按要求返回测试结果，请核对协议');
  return true;
}
