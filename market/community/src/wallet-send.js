import { coinText, parseCoins } from './coins.js';
import { addressType, purposes, transferRequest, checkTransfer, checkReceipt } from './wallet-team.js';

const $ = id => document.getElementById(id);
const text = (id, value) => { $(id).textContent = value; };
const statuses = {
  confirmed:'已在团队链确认。请在钱包流水中核对交易。',
  pending:'已提交，等待团队链确认。请勿重复付款。',
  unknown:'广播结果未知。请核对这笔交易，仅在待核对列表中重交原交易。',
  conflict:'输入已被其他交易占用。请核对原交易，勿重复付款。',
};

async function post(path, body) {
  const response = await fetch('/api/wallet/' + path, {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body),
    cache:'no-store', credentials:'same-origin', redirect:'error', signal:AbortSignal.timeout(30000),
  });
  if (response.status === 401) {
    location.replace('/login.html');
    throw Error('请重新登录');
  }
  const data = await response.json();
  if (!response.ok) throw Error(typeof data.error === 'string' ? data.error : '钱包服务暂时不可用');
  return data;
}

export function bindSend(current, refresh) {
  const modal = $('send'), form = $('send-form'), submit = $('confirm-send');
  const preview = $('payment-preview');
  let wallet, draft, busy = false, submitted = false;
  function status(message, error = false) {
    $('send-status').classList.toggle('invalid', error);
    text('send-status', message);
  }
  function lock(on) {
    busy = on;
    for (const field of modal.querySelectorAll('button, textarea, input')) field.disabled = on;
  }
  function step(next, title) {
    text('send-title',title);
    for (const id of ['send-form','confirmation','receipt']) $(id).hidden = id !== next;
    status('');
  }
  function row(label, value) {
    const line = document.createElement('div');
    const name = document.createElement('span'), item = document.createElement('b');
    name.textContent = label;
    item.textContent = value;
    line.append(name, item);
    preview.append(line);
  }
  function amountHint() {
    const v = $('send-amount').value;
    const hint = '请预留手续费，实际金额以报价为准。';
    try {
      if (v && BigInt(parseCoins(v)) > BigInt(wallet.available)) return text('amount-hint','金额超过可用余额。');
      text('amount-hint',hint);
    } catch (err) { text('amount-hint',err.message); }
  }
  function begin(original) {
    if (busy || modal.open || current()?.mode !== 'team') return;
    wallet = current();
    submitted = false;
    draft = null;
    preview.replaceChildren();
    text('tx-id','');
    text('sender','团队测试链 xctest2 · ' + wallet.name + ' · 身份 ' + wallet.did.slice(0,10) + '…' + wallet.did.slice(-8));
    if (original) {
      if (!wallet.unresolved?.includes(original)) return;
      step('confirmation','核对原交易');
      row('交易用途', purposes[original.purpose]);
      row('原交易编号',original.txId);
      text('send-warning','只重播此编号对应的原签名交易，不会更改收款人或金额。请核对交易记录后确认。');
      text('edit-send','取消');
      text('confirm-send','仅重交原交易');
      draft = Object.freeze({did:wallet.did,txId:original.txId});
    } else {
      form.reset();
      amountHint();
      step('send-form','转账');
    }
    modal.showModal();
    if (!original) $('recipient').focus();
  }
  modal.addEventListener('cancel', e => { if (busy) e.preventDefault(); });
  modal.addEventListener('close', () => {
    draft = wallet = null;
    form.reset();
    text('sender','');
    text('tx-id','');
    preview.replaceChildren();
    if (submitted) refresh();
  });
  $('start-send').onclick = () => begin();
  $('send-amount').oninput = amountHint;
  $('edit-send').onclick = () => {
    if (busy) return;
    if (draft?.txId) return modal.close();
    draft = null;
    step('send-form','转账');
    $('recipient').focus();
  };
  form.onsubmit = async e => {
    e.preventDefault();
    if (busy || draft || current() !== wallet || !modal.open || form.hidden) return;
    lock(true);
    status('正在核对地址、余额和手续费…');
    try {
      const request = transferRequest(wallet, $('recipient').value, $('send-amount').value);
      const q = await post('quote', request);
      if (current() !== wallet || !modal.open) return;
      draft = checkTransfer(q,request,wallet);
      preview.replaceChildren();
      row('收款地址',q.address);
      row('地址类型',addressType(q.address) === 'P2PQH' ? '普通地址 · P2PQH' : '市场账户 · P2SH32');
      row('转账金额',coinText(q.amount));
      row('手续费',coinText(q.fee));
      row('找零回本钱包',coinText(q.change));
      row('总支出',coinText(q.total));
      text('send-warning','确认后，本机将使用当前测试身份签名并广播。普通转账无法撤销，也不会替代订单锁款。');
      text('edit-send','返回修改');
      text('confirm-send','确认签名并发送');
      step('confirmation','确认转账');
    } catch (err) {
      status(err.name === 'TimeoutError' ? '报价超时，尚未转账。请重新核对。' : err.message,true);
    } finally { lock(false); }
  };
  submit.onclick = async () => {
    if (busy || !draft || submitted || current() !== wallet || !modal.open || $('confirmation').hidden) return;
    const intent = draft;
    lock(true);
    submitted = true;
    draft = null;
    status(intent.txId ? '正在重交原交易，请勿重复操作…' : '正在签名并提交，请勿关闭页面或重复操作…');
    try {
      const response = await post(intent.txId ? 'retry' : 'send',intent);
      const receipt = checkReceipt(response,intent.txId);
      if (!modal.open || wallet !== current()) return;
      text('tx-id',receipt.txId);
      text('receipt-state',statuses[receipt.status]);
      step('receipt',receipt.status === 'confirmed' ? '已确认' : receipt.status === 'pending' ? '已提交' : '需要核对');
    } catch (err) {
      $('confirmation').hidden = true;
      status((err.name === 'TimeoutError' ? '提交超时。' : err.message + ' ') +
        '请关闭窗口并核对钱包流水和待核对记录，勿再次发起付款。',true);
    } finally { lock(false); }
  };
  return begin;
}
