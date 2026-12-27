import { deliveries, deliveryOptions } from './community.js';
import { linkFile } from './delivery.js';
import { fileProgress } from './file-progress.js';
import { datasetFile } from './fingerprint.js';
import { purchasedFileLookup } from './rights.js';
import { rightsView } from './rights-view.js';
import { updateSample } from './sample-view.js';
import { readFile } from './source.js';
import { options } from './ui.js';

// 原件、文件夹和地址控件均不设 name，不随挂单表单提交。
export function sourcePicker() {
  return `<fieldset data-source-picker>
    <legend>数据来源</legend>
    <div class="source-options">
      <button type="button" data-source="local" aria-pressed="true">本地文件或文件夹</button>
      <button type="button" data-source="link" aria-pressed="false">开放链接</button>
    </div>
    <div data-local-source>
      <div class="source-files">
        <label>选择文件<input type="file" data-source-file multiple aria-label="选择文件"></label>
        <label>选择文件夹<input type="file" data-source-folder webkitdirectory multiple aria-label="选择文件夹"></label>
      </div>
      <small>文件夹和多个文件将在本机打包为 ZIP，整包上限 2 GiB。请先移除私密文件。</small>
    </div>
    <div data-link-source hidden>
      <input type="url" data-source-url aria-label="开放链接地址" placeholder="https://…" autocomplete="off" spellcheck="false" maxlength="2048" disabled>
      <small>仅加密交付 HTTPS 地址，不访问原站。请勿填写含有登录凭据的链接。</small>
    </div>
    <p class="source-status" role="status"></p>
    <div data-source-info hidden>
      <small data-source-hash></small>
      <label>类型<select data-source-level><option value="raw">原始数据</option><option value="processed">已整理</option></select></label>
    </div>
  </fieldset>`;
}

export async function prepareSource(state, input, signal, meter) {
  let file, fingerprint;
  if (input.kind === 'link') {
    ({ file, fingerprint } = await linkFile(input.url));
  } else if (input.kind === 'local') {
    const { files, folder } = input;
    if (!files?.length) throw new Error('请选择非空文件或文件夹');
    const archive = folder || files.length > 1;
    file = archive ? await datasetFile(files, signal, meter) : files[0];
    ({ fingerprint } = await readFile(file, archive ? 'dataset-v1' : 'auto', { signal, meter }));
  } else {
    throw new Error('请选择本地文件或文件夹，或填写开放链接');
  }
  signal?.throwIfAborted();
  const owned = state.assets.find(a => a.owner === state.did && a.fingerprint === fingerprint);
  if (!owned && !state.canSaveAsset) throw new Error('当前服务不支持保存新资产');
  meter?.update('正在核对转售授权');
  const purchased = await purchasedFileLookup(state)(file, fingerprint, signal);
  signal?.throwIfAborted();
  const rights = rightsView(state, purchased || fingerprint);
  return { asset: owned || { fingerprint }, file, fromPicker: true, existing: !!owned, ...rights };
}

export function mountSourcePicker(form, state, resetDraft) {
  const find = selector => form.querySelector(selector);
  const local = find('[data-local-source]'), remote = find('[data-link-source]');
  const single = find('[data-source-file]'), folder = find('[data-source-folder]'), url = find('[data-source-url]');
  const info = find('[data-source-info]'), level = find('[data-source-level]'), status = find('.source-status');
  const submit = find('footer .primary'), rights = find('[data-rights]');
  const { fingerprint, delivery } = form.elements;
  const demand = state.demands.find(d => d.id === form.dataset.demand);
  const modes = form.querySelectorAll('[data-source]');
  let task;
  function clear(link) {
    task?.abort();
    form.draft = null;
    submit.disabled = true;
    info.hidden = rights.hidden = find('.assistant').hidden = find('[data-sampling]').hidden = true;
    rights.replaceChildren();
    fingerprint.value = '';
    updateSample(fingerprint, state.did);
    resetDraft();
    find('.source').value = '';
    find('.assistant').open = false;
    find('.error').textContent = status.textContent = '';
    status.classList.remove('source-error');
    const previous = delivery.value;
    const choices = link ? { link: deliveries.link } : deliveryOptions();
    delivery.innerHTML = options(choices);
    const accepted = demand?.deliveries.filter(v => Object.hasOwn(choices, v)) ?? [];
    delivery.value = accepted.length && !accepted.includes(previous) ? accepted[0] :
      Object.hasOwn(choices, previous) ? previous : Object.keys(choices)[0];
  }
  async function select(input) {
    const link = input.kind === 'link';
    clear(link);
    if (link ? !input.url.trim() : !input.files.length) return;
    task = new AbortController();
    const { signal } = task;
    const current = () => !signal.aborted && form.isConnected && form.closest('dialog').open;
    const meter = fileProgress(({ text }) => { if (current()) status.textContent = text; });
    try {
      const draft = await prepareSource(state, input, signal, meter);
      if (!current()) return;
      form.draft = draft;
      fingerprint.value = draft.asset.fingerprint;
      info.hidden = false;
      level.value = draft.asset.level || 'raw';
      level.disabled = draft.existing;
      find('[data-source-hash]').textContent = '数据指纹 · ' + fingerprint.value;
      rights.hidden = !draft.html;
      rights.innerHTML = draft.html;
      const caption = link ? '已核对地址格式' : input.folder || input.files.length > 1
        ? '已打包 ' + input.files.length + ' 个文件' : draft.file.name;
      status.textContent = caption + (draft.existing ? ' · 已关联同指纹资产' : '');
      find('[data-sampling]').hidden = link;
      find('.assistant').hidden = link;
      updateSample(fingerprint, state.did);
      submit.disabled = draft.blocked;
    } catch (error) {
      if (!current()) return;
      status.classList.add('source-error');
      status.textContent = error.message;
    }
  }
  for (const button of modes) button.onclick = () => {
    const link = button.dataset.source === 'link';
    if (link === local.hidden) return;
    for (const option of modes) option.setAttribute('aria-pressed', String(option === button));
    local.hidden = link;
    remote.hidden = url.disabled = !link;
    single.value = folder.value = url.value = '';
    clear(link);
    if (link) url.focus();
  };
  for (const field of [single, folder]) field.onchange = () => {
    const files = [...field.files];
    // 清空原生选择器，允许用户重新选择同名文件。只有内存中的草稿可提交。
    field.value = '';
    select({ kind: 'local', files, folder: field === folder });
  };
  url.oninput = () => select({ kind: 'link', url: url.value });
  form.closest('dialog').addEventListener('close', () => task?.abort(), { once: true });
  clear(false);
}
