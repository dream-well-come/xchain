import { purchase, backupPurchase, recoverPurchase } from './purchase-backup.js';
import { esc, action } from './ui.js';

export function backupForm(t, importing) {
  const title = importing ? '恢复交易备份' : '备份本单';
  return [title, `<p>订单 <code>${esc(t.id)}</code></p>
    <p>${importing ? '只恢复本机副本或断点。请在原设备暂停传输，并在新设备选择同一买家和订单。不会覆盖已有副本、自动签收或付款。' :
      '单独保存本单的密文、钥匙包和接收进度。只有断点时仍需卖家在线续传。收齐后请重新备份。'}</p>
    <small>仅在本机处理，不含钱包和聊天。请勿使用钱包密码、助记词或私钥。备份密码遗失无法找回。</small>
    ${importing ? '<label>交易备份文件<input type="file" accept=".wbk" required></label>' : ''}
    <label>独立备份密码<input type="password" autocomplete="new-password" required minlength="12" maxlength="256" placeholder="至少 12 位"></label>
    ${importing ? '' : '<label>再次输入备份密码<input type="password" autocomplete="new-password" required maxlength="256"></label>'}
    <small role="status"></small>
    <footer>${action('close', '', '返回', 'outline')}<button class="primary" type="submit" data-order="${esc(t.id)}">${importing ? '核验并恢复' : '加密并下载'}</button></footer>`];
}

export async function submitBackup(form, state, service, modal, refresh) {
  const submit = form.querySelector('[data-order]');
  if (!submit || submit.disabled) return;
  const id = submit.dataset.order;
  const [password, again] = form.querySelectorAll('[type=password]');
  const error = form.querySelector('.error'), status = form.querySelector('[role=status]');
  const file = form.querySelector('[type=file]')?.files[0];
  const controller = new AbortController(), { signal } = controller;
  const cancel = () => controller.abort();
  form.cancelBackup = cancel;
  modal.addEventListener('close', cancel, { once:true });
  submit.disabled = true;
  error.textContent = '';
  try {
    if (again && again.value !== password.value) throw Error('两次输入的密码不一致');
    const order = purchase(state, id);
    const recheck = async () => {
      const current = purchase(await service.read(), id);
      if (!form.isConnected || current.scope !== order.scope ||
          (order.t.termsHash && current.t.termsHash !== order.t.termsHash) ||
          (!again && !order.t.termsHash && (current.t.termsHash || current.t.cloudStatus !== order.t.cloudStatus ||
            current.t.status !== order.t.status || current.t.fundingPending))) throw Error('当前身份或订单已变化，请重新核对');
      signal.throwIfAborted();
    };
    const progress = (n, total) => { status.textContent = '正在本机处理 ' + Math.floor(n / total * 100) + '%'; };
    status.textContent = '正在本机核对订单资料…';
    if (again) {
      const backup = await backupPurchase(order, password.value, signal, progress);
      await recheck();
      const link = document.createElement('a');
      link.download = 'purchase-' + id.slice(0, 12) + '.wbk';
      link.href = URL.createObjectURL(backup.file);
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
      status.textContent = '已请求下载' + (backup.complete ? '完整交易备份。' : '接收进度备份，收齐后请重新备份。') + '请将文件和密码分开保管。';
    } else {
      const auto = state.automatic, job = auto && auto.get(id);
      const running = ['running','waiting'].includes(job?.stage);
      if (running) auto.pause(id);
      try {
        const run = () => recoverPurchase(order, file, password.value, signal, progress, recheck);
        const wait = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
        const restored = await (navigator.locks ? navigator.locks.request('ds-auto:' + state.did + ':' + id + ':out',
          { signal:wait }, run) : run());
        status.textContent = restored.complete ? '已恢复本单密文。请返回我的交易按当前链上状态继续核验。'
          : '已恢复接收进度。请保持双方在线，如已暂停请恢复传输。';
      } catch (error) {
        if (error.name === 'TimeoutError') throw Error('其他标签页正在传输本单，请先暂停再恢复。');
        throw error;
      } finally {
        if (running && auto.get(id) === job) auto.resume(id);
        refresh();
      }
    }
    form.reset();
  } catch (e) {
    status.textContent = '';
    error.textContent = e.message;
  } finally {
    submit.disabled = false;
    modal.removeEventListener('close', cancel);
    delete form.cancelBackup;
  }
}
