import { canSample } from './community.js';
import { checkedFile, readLocal, readSecret, sellerId } from './vault.js';
import { checkedSample, sampleLabel } from './sample.js';
import { MAX_READ_BYTES } from './source.js';

function display(area, sample, label) {
  const pre = document.createElement('pre');
  pre.className = 'sample-content';
  pre.textContent = sample.text;
  area.replaceChildren(label ? sampleLabel(sample) : '', pre);
}

async function original(did, fingerprint) {
  const id = sellerId(did, fingerprint);
  const local = await readLocal(id);
  if (!local) throw new Error('本机没有此资产的原件，请在「发布数据」中重新选择文件后发布。');
  if ((local.cipher.size ?? local.cipher.byteLength) > MAX_READ_BYTES + 16) {
    throw new Error('该原件超过 32 MiB，请关闭抽样后直接发布。');
  }
  return checkedFile(local, await readSecret(id, local), fingerprint);
}

// 仅卖家当前页面读取原件。修改比例、切换资产或关闭展示会立即作废上一份预览。
export function updateSample(target, did) {
  const form = target.form;
  const toggle = form.querySelector('[data-sample]'), field = form.elements.sampleRate;
  const area = form.querySelector('.sample-preview'), fingerprint = form.elements.fingerprint.value;
  clearTimeout(form.sampleTimer);
  form.sampleTimer = null;
  form.publicPreview = null;
  area.replaceChildren();
  toggle.disabled = !canSample(fingerprint) || form.draft?.file?.size > MAX_READ_BYTES;
  if (target.name === 'fingerprint' || toggle.disabled) toggle.checked = false;
  form.querySelector('[data-no-source]').hidden = !toggle.disabled;
  field.disabled = !toggle.checked;
  form.querySelector('.sample-field').hidden = !toggle.checked;
  if (!toggle.checked) {
    field.value = '';
    return;
  }
  if (target === toggle && field.defaultValue) field.value = field.defaultValue;
  field.setCustomValidity('');
  if (!field.validity.valid) return;
  const rate = field.valueAsNumber;
  if (rate === Number(field.defaultValue)) {
    area.textContent = '比例未变，保留原样本。';
    return;
  }
  area.textContent = '正在本机抽样…';
  field.setCustomValidity('请先等待样本生成并核对内容');
  const timer = form.sampleTimer = setTimeout(async () => {
    const current = () => form.isConnected && form.sampleTimer === timer && toggle.checked;
    if (!current()) return;
    try {
      const { extractSample } = await import('./extract-sample.js');
      const file = form.draft?.file ?? await original(did, fingerprint);
      if (!current()) return;
      const sample = await extractSample(file, fingerprint, rate);
      if (!current()) return;
      display(area, sample, true);
      form.publicPreview = { fingerprint, sample };
      field.setCustomValidity('');
    } catch (e) {
      if (!current()) return;
      area.textContent = e.message;
      field.setCustomValidity(e.message);
    }
  }, 180);
}

export async function showSample(area, service, item) {
  if (!area) return;
  try {
    const sample = checkedSample(await service.readSample(item.id));
    if (['rate', 'unit', 'count', 'total'].some(k => sample[k] !== item.sample[k])) throw new Error('挂单样本已变更，请刷新核对');
    display(area, sample, false);
  } catch (e) {
    area.textContent = e.message || '读取样本失败，请刷新重试';
  }
}
