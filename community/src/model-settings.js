import { modelOrigins, createConnection, testConnection } from './connection.js';
import { action, icon } from './ui.js';

export function destination(connection) {
  return connection ? connection.modelId + ' · ' + new URL(connection.endpoint).origin : '';
}

// 独立表单，配置只交给当前页面的调用方，不交给社区操作接口。
export function configureModel(modal, current, save) {
  modal.innerHTML = `<form class="model-config" method="dialog" autocomplete="off">
    <div class="row"><h2 id="dialog-title">大模型设置</h2>
      ${action('close', '', icon('close') + '<span class="sr">关闭</span>', 'close')}</div>
    <label>接口类型<select name="protocol">
      <option value="openai">OpenAI 兼容 · JSON 模式</option>
      <option value="schema">OpenAI 兼容 · JSON Schema</option>
      <option value="ollama">Ollama · 原生接口</option>
    </select></label>
    <label>服务地址<input name="endpoint" type="url" required maxlength="1024" spellcheck="false" placeholder="https://api.example.com/v1">
      <small>填写 API 基址或完整接口地址。线上服务使用 HTTPS，本机可用 http://127.0.0.1 加端口。服务需允许浏览器跨域访问。</small></label>
    <label>模型名称<input name="modelId" required maxlength="256" spellcheck="false" placeholder="填写服务商提供的模型 ID"></label>
    <label>API 密钥（选填）<input type="password" name="apiKey" autocomplete="new-password" spellcheck="false"
      placeholder="${current ? '如需密钥，请重新填写' : '仅用于该地址的身份验证'}"></label>
    <small>仅在本页内存中使用，刷新或切换身份后清除。请使用受信任的地址和限额密钥。测试仅发送固定示例，服务商可能计费。</small>
    <div class="connection-status" role="status"></div>
    <footer>${current ? '<button type="button" class="link" data-clear>清除配置</button>' : ''}
      <button type="button" class="outline" data-test>测试连接</button>
      <button class="primary">保存并选用</button></footer>
  </form>`;
  const form = modal.firstElementChild, f = form.elements;
  if (modelOrigins) {
    f.endpoint.nextElementSibling.textContent = modelOrigins.length
      ? '本站可连接 ' + modelOrigins.join('、') + '。请确认服务商和数据使用范围。'
      : '本站未启用外部模型连接。';
  }
  const status = form.querySelector('.connection-status'), test = form.querySelector('[data-test]');
  if (current) for (const k of ['protocol','endpoint','modelId']) f[k].value = current[k];
  let task;
  const reset = () => {
    task?.abort();
    status.textContent = '';
    test.disabled = false;
  };
  const read = () => createConnection({ protocol: f.protocol.value, endpoint: f.endpoint.value,
    modelId: f.modelId.value, apiKey: f.apiKey.value });
  const finish = value => {
    reset();
    f.apiKey.value = '';
    modal.close();
    save(value);
  };
  form.oninput = reset;
  modal.addEventListener('close', reset, { once: true });
  if (current) form.querySelector('[data-clear]').onclick = () => finish(null);
  test.onclick = async () => {
    if (!form.reportValidity()) return;
    const run = task = new AbortController();
    test.disabled = true;
    status.textContent = '正在测试连接…';
    try {
      await testConnection(read(), run.signal);
      if (!run.signal.aborted) status.textContent = '连接成功，已收到有效的结构化回复。';
    } catch (e) {
      if (!run.signal.aborted) status.textContent = e.name === 'TimeoutError' ? '连接超时，请检查服务地址。' : e.message;
    } finally {
      if (task === run) test.disabled = false;
    }
  };
  form.onsubmit = event => {
    event.preventDefault();
    event.stopPropagation();
    try { finish(read()); }
    catch (e) { status.textContent = e.message; }
  };
  modal.showModal();
}
