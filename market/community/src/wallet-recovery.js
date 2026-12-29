// 只在已验包的买家付款窗口与插件间短暂传递。禁止将这份附件放入 HTTP 请求或签名参数。
import { addLocal, buyerId, byteSize, digest, readLocal } from './vault.js';
import { orderContext } from './rc2-package.js';
import { purchase } from './purchase-backup.js';

const pending = new Map();
const hash = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const key = txid => 'purchase.lock.' + txid;
const name = id => 'purchase-' + id.slice(0,12) + '.xcp';
const mismatch = () => { throw Error('购买恢复资料与当前买家或订单不一致，已停止锁款'); };

function download(blob, filename) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(link.href),60000); }
}

// 头部仅容纳钱包认证过的密封记录，原密文直接拼接，不复制完整大文件。
export function recoveryFile(record, txid, cipher) {
  if (!hash(txid) || record?.txid !== txid || record.to !== 'xctest2/purchase/1' ||
      record.amount !== 0 || record.fee !== 0 || !Number.isSafeInteger(record.time) ||
      typeof record.sealed?.iv !== 'string' || record.sealed.iv.length !== 16 ||
      typeof record.sealed.ciphertext !== 'string' || !record.sealed.ciphertext.length ||
      record.sealed.ciphertext.length > 15000) throw Error('缺少钱包密封凭据，请单独导出密文，并在原钱包另存凭据。');
  const meta = new TextEncoder().encode(JSON.stringify({
    txid, to:record.to, amount:0, fee:0, time:record.time,
    sealed:{iv:record.sealed.iv,ciphertext:record.sealed.ciphertext}
  }));
  if (meta.length > 16384) throw Error('凭据长度异常');
  const length = new DataView(new ArrayBuffer(4));
  length.setUint32(0,meta.length);
  return new Blob(['XCP1',length,meta,cipher],{type:'application/octet-stream'});
}

// Only the original checkout dialog owns the two calls. No continuation survives a reload.
export async function withPurchase(state, trade, { packet, details }, auto, submit, progress) {
  const {t,context} = purchase(state,trade.id);
  if (pending.has(t.id) || !state.chain?.team || !state.chain.plugin || t.proofPolicy !== 'hkdf-zk-v1' ||
      !hash(t.termsHash) || t.digest !== packet.digest || context !== orderContext(trade,trade) ||
      (trade.termsHash && t.termsHash !== trade.termsHash)) mismatch();
  const { factor, secretHash, keyHash, ext } = details;
  const recovery = {context,termsHash:t.termsHash,factor,secretHash,keyHash,iv:packet.iv,
    digest:packet.digest,ext,size:byteSize(packet.cipher)};
  const current = {recovery,buyer:t.buyer,notice:''};
  if (progress && state.chain.walletAccount && !t.fundingPending && !t.termsTxId &&
      !t.lockTxId && t.status === 'ordered' && t.commission === '0' && t.fundingFee === '50000')
    current.checkout = {progress, recovery, trade:t};
  pending.set(t.id,current);
  try {
    let result = await submit();
    const flow = current.checkout;
    if (flow?.txId) {
      if (result.status !== 'fundingPending' || result.txId !== flow.txId) mismatch();
      try {
        await waitForFunding(flow);
        flow.confirmed = true;
        progress.signal.throwIfAborted();
        result = await submit();
        if (result.status === 'fundingPending') throw Error('尚未收到锁款回执。');
      } catch (e) {
        if (progress.signal.aborted) throw e;
        throw Error('自动锁款已停止。' + e.message +
          ' 请返回「我的交易」核对结果。仅在原单显示备款已确认且尚未锁款时点「继续锁款」，勿重复备款。');
      }
    }
    let notice = current.notice;
    if (current.record) {
      try {
        const file = recoveryFile(current.record,result.txId,packet.cipher);
        notice = ' 本单加密凭据已保存在钱包。';
        if (auto) {
          download(file,name(t.id));
          notice += ' 已请求下载恢复包，请确认下载完成后再关闭页面。';
        }
      } catch { notice = ' 恢复包未下载，请核对锁款编号并从交易详情另存。勿重复签名。'; }
    }
    return {result,notice};
  } finally {
    current.checkout?.close?.();
    pending.delete(t.id);
  }
}

export function purchaseCheckout(id, actor) {
  const slot = pending.get(id);
  if (slot && slot.buyer !== actor) mismatch();
  return slot?.checkout;
}

async function waitForFunding(flow) {
  const {trade,txId,ends,progress:{signal,poll,show}} = flow;
  const deadline = AbortSignal.any([signal,AbortSignal.timeout(Math.max(1,ends-Date.now()))]);
  const expired = () => Error('钱包确认已到期或已关闭。');
  for (;;) {
    if (deadline.aborted || Date.now() >= ends) throw expired();
    show(2,'备款已提交，等待入块。通常约 2 分钟出一个块。请保留两个窗口，关闭即停止自动锁款。',txId);
    const [wallet,snapshot] = await Promise.all([flow.status(),poll(deadline)]);
    if (!wallet.waiting || wallet.ends !== ends || deadline.aborted || Date.now() >= ends) throw expired();
    const {t,context} = purchase(snapshot,trade.id);
    if (!snapshot.chain?.team || !snapshot.chain.plugin || !snapshot.chain.walletAccount ||
        t.status !== 'ordered' || t.accountNotice || !t.fundingPending || t.termsTxId !== txId ||
        t.termsHash !== trade.termsHash || t.digest !== trade.digest || context !== flow.recovery.context ||
        t.fundingFee !== trade.fundingFee || !Number.isSafeInteger(t.fundingHeight) || t.fundingHeight < 0 ||
        !Number.isSafeInteger(snapshot.chain.height) || t.fundingHeight > snapshot.chain.height) mismatch();
    if (t.fundingHeight > 0) {
      show(3,'备款已在区块 #' + t.fundingHeight + ' 确认。正在复核并自动锁款，无需再次输入密码。',txId);
      return;
    }
    await new Promise(resolve => setTimeout(resolve,2500));
  }
}

export function purchaseAttachment(id, actor, params) {
  const slot = pending.get(id);
  if (!slot) return;
  if (slot.buyer !== actor || params?.termsHash !== slot.recovery.termsHash ||
      params.payment?.secretHash !== slot.recovery.secretHash || slot.used) mismatch();
  slot.used = true;
  return {
    recovery:slot.recovery,
    legacy() { slot.notice = ' 旧插件未保存购买凭据，请在交易详情备份本单。'; },
    saved(record) {
      if (!record || !hash(record.txid)) {
        slot.notice = ' 未收到密封凭据，请在钱包核对本单并保留原密文。';
        return;
      }
      slot.record = record;
      // 已签名后不等待浏览器存储。写入失败时，钱包中仍有加密凭据。
      void addLocal(key(record.txid),record).catch(() => {});
    }
  };
}

export async function exportPurchase(service, state, button, signal) {
  const id = button.dataset.id;
  const { t, scope, context } = purchase(state,id);
  const packed = button.dataset.action === 'savePurchase';
  if (!hash(t.digest) || !hash(t.termsHash) || (packed && !hash(t.lockTxId))) throw Error('请核对原订单');
  let target;
  if (packed && globalThis.showSaveFilePicker) {
    try { target = await showSaveFilePicker({suggestedName:name(id)}); }
    catch (e) { if (e.name === 'AbortError') return '已取消保存。'; throw Error('无法选择保存位置，请检查浏览器权限。'); }
  }
  async function check() {
    signal.throwIfAborted();
    const next = purchase(await service.read(),id);
    signal.throwIfAborted();
    if (!button.isConnected || next.scope !== scope || next.t.lockTxId !== t.lockTxId ||
        next.t.digest !== t.digest || next.t.termsHash !== t.termsHash) throw Error('身份或订单已变化，请重新核对');
  }
  await check();
  const packet = await readLocal(buyerId(context));
  if (!packet || packet.digest !== t.digest || await digest(packet.cipher,signal) !== t.digest)
    throw Error('未找到匹配的密文，请从原设备导出或联系卖家补发。');
  const file = packed ? recoveryFile(await readLocal(key(t.lockTxId)),t.lockTxId,packet.cipher)
    : new Blob([packet.cipher],{type:'application/octet-stream'});
  await check();
  if (target) {
    const stream = await target.createWritable();
    try {
      await stream.write(file);
      await check();
      await stream.close();
    } catch (e) { await stream.abort().catch(()=>{}); throw e; }
    return '恢复包已保存。若使用同步盘，请另行核对同步状态。';
  }
  download(file,packed ? name(id) : 'cipher-'+id.slice(0,12)+'.bin');
  return '已请求下载，请检查下载目录。';
}
