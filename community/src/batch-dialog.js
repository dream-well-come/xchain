import { walletIdentity, action, esc, icon, money, nameOf } from './ui.js';
import { transferProgress } from './file-progress.js';
import { pendingSales } from './transfer.js';
import { hasLocal, sellerPacketId } from './vault.js';
import { permissionsView } from './views.js';

export function batchDialog(modal, state, reload, send) {
  const orders = pendingSales(state);
  if (orders.length < 2) return reload();
  modal.innerHTML = `<form class="transfer batch">
    <div class="row"><h2 id="dialog-title">批量发送</h2>${action('close', '', icon('close') + '<span class="sr">关闭</span>', 'close')}</div>
    ${walletIdentity(state)}
    <p>请核对买家和订单，勾选要发送的订单。双方需在线，连接时会交换网络地址。最多同时发送两笔，其余排队。</p>
    <div class="batch-list">${orders.map(({ trade: t, listing }) => `
      <section data-order="${esc(t.id)}">
        <div class="row"><label><input name="selected" type="checkbox"> ${nameOf(state, t.buyer)}</label><small>${money(t.amount,state.chain)}</small></div>
        <small title="${esc(t.id)}">${esc(listing.title)} · ${listing.delivery === 'link' ? '链接' : '原件'} · 订单尾号 ${esc(t.id.slice(-8))}</small>
        <details><summary>领取和退款权限</summary>${permissionsView(t)}</details>
        <progress hidden max="100" aria-label="本单文件进度"></progress><small data-file-timing hidden></small>
        <div class="row"><p class="transfer-status" role="status"></p><button type="button" class="link" hidden>停止</button></div>
        <div class="error" role="alert"></div>
      </section>`).join('')}</div>
    <small>发送时逐单签名，并向领款服务加密提交每单的一次性秘密。买家自行确认锁款。</small>
    <footer></footer></form>`;
  const form = modal.firstElementChild, footer = form.querySelector('footer');
  const rows = [...form.querySelectorAll('section')].map((el, i) => ({
    order: orders[i], done: false, pick: el.querySelector('[name=selected]'),
    status: el.querySelector('.transfer-status'), timing: el.querySelector('[data-file-timing]'),
    error: el.querySelector('.error'), bar: el.querySelector('progress'), stop: el.querySelector('button'),
  }));
  let running = false, started = false;
  const selected = () => rows.filter(row => !row.done && row.pick.checked);
  function refresh() {
    if (running) return;
    const done = rows.filter(row => row.done).length, n = selected().length;
    footer.innerHTML = `<small>已发送 ${done} / ${rows.length} 笔</small>` + (done === rows.length
      ? action('close', '', '完成', 'primary')
      : (started ? action('close', '', '返回交易', 'outline') : '') +
        `<button type="submit" class="primary" ${n ? '' : 'disabled'}>开始发送 (${n})</button>`);
  }

  async function deliver(row) {
    const { order, status, stop, bar, error } = row;
    const controller = new AbortController();
    row.controller = controller;
    stop.hidden = false;
    stop.onclick = () => controller.abort();
    const meter = transferProgress(bar, status, row.timing);
    meter.reset();
    status.textContent = '等待买家连接…';
    try {
      if (!await hasLocal(order.sourceId) && !await hasLocal(sellerPacketId(order.context))) {
        throw new Error('本机缺少副本，请返回该订单，单独发送并重新关联原件或链接。');
      }
      await send(order, controller.signal, {
        meter,
        connected() { status.textContent = '已连接，正在准备密文并核对断点…'; },
        progress(offset, size) {
          bar.hidden = false;
          bar.value = 100 * offset / size;
          status.textContent = offset === size ? '正在核对签名和回执…' : '正在传输密文 · ' + Math.floor(bar.value) + '%';
        },
      });
      row.done = true;
      status.textContent = '已发送，等待买家确认锁款';
    } catch (e) {
      meter.reset();
      error.textContent = controller.signal.aborted ? '已停止，可与买家重新连接。' : e.message || '发送失败，请重新连接';
    } finally {
      bar.hidden = stop.hidden = true;
      stop.onclick = null;
      row.controller = null;
    }
  }

  form.oninput = refresh;
  form.onsubmit = async e => {
    e.preventDefault();
    e.stopPropagation();
    const queue = selected();
    if (running || !queue.length) return;
    running = started = true;
    for (const row of rows) row.pick.disabled = true;
    for (const row of queue) {
      row.error.textContent = '';
      row.status.textContent = '排队中';
    }
    footer.innerHTML = action('close', '', '停止并关闭', 'outline');
    async function worker() {
      while (modal.open && modal.contains(form) && queue.length) await deliver(queue.shift());
    }
    await Promise.all([worker(), worker()]);
    running = false;
    for (const row of rows) row.pick.disabled = row.done;
    refresh();
  };
  modal.addEventListener('close', () => {
    for (const row of rows) row.controller?.abort();
    if (started) reload();
  }, { once: true });
  refresh();
  modal.showModal();
}
