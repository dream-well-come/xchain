import { walletIdentity, action, esc, icon, money, nameOf } from './ui.js';
import { measure, transferProgress } from './file-progress.js';
import { connectPeer, relayOnly } from './rtc.js';
import { orderOf, automaticOrder, transferKeys, transferFile } from './transfer.js';
import { cloudSale, cloudPurchase } from './cloud.js';
import { buyerId, readLocal, readSecret, checkedFile, saveLocalFile, partials, digest, cacheFile, removeLocal } from './vault.js';
import { commitments, openOrder, orderContext } from './rc2-package.js';
import { hasInput, inputContext, linkFile, localFile, resultId, stageInput } from './delivery.js';
import { datasetFile, fingerprintOf } from './fingerprint.js';
import { chatButton, permissionsView, sampleButton, tradeNotices } from './views.js';
import { buyerTotal, settlementRangeIssue } from './community.js';
import { disclosed, isConfirmed, nonblank } from './trade.js';
import { batchDialog } from './batch-dialog.js';
import { deliveryEvidence } from './delivery-evidence.js';

export function paymentNotice({ status, txId }, refund, payload) {
  const messages = refund ? { refundPending:'退款已提交，等待入块。', refunded:'本金已退回。' } : {
    fundingPending:'正在等待备款确认，尚未锁款。确认后请在原订单继续锁款，无需重新备款。取消订单不退已付备款费。',
    pending:'已提交锁款，等待入块。', locked:'已锁款，等待运营方领取。',
    confirmed:`领取交易已确认，货款已结清。请返回交易核验${payload}。`,
  };
  if (!nonblank(txId) || typeof status !== 'string' || !Object.hasOwn(messages, status)) throw new Error('提交状态未知，请刷新核对');
  return messages[status];
}

// 单发和批量使用同一套身份、订单复核、签单和传输流程。每个连接独立生成临时密钥。
export function session(service, host, order, signal, automatic = false) {
  const { role, trade, context, rc2 } = order;
  const actor = trade[role], tradeId = trade.id;
  const http = (timeout = 15000) => AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  async function submit(fields) {
    signal.throwIfAborted();
    const settlement = rc2 && ['seal','lock','refund','extensionQuote','extensionFund'].includes(fields.action);
    const result = await host.advance({ actor, tradeId, ...fields }, http(settlement ? 210000 : 15000));
    signal.throwIfAborted();
    return result;
  }
  async function chain(action, fields) {
    const result = await submit({ action, ...fields });
    if (['seal','verify'].includes(action) && (result.verified !== true || result.status !== trade.status)) {
      throw new Error('本单签名或秘密保管凭证未通过核验，已停止锁款');
    }
    return result;
  }
  async function recheck() {
    signal.throwIfAborted();
    const snapshot = await (automatic && service.poll ? service.poll() : service.read());
    if (automatic && !snapshot.automaticTransfer) throw Error('自动传输暂不可用，请刷新核对');
    const current = automatic ? automaticOrder(snapshot, snapshot.trades.find(t => t.id === tradeId)) : orderOf(snapshot, tradeId);
    if (!current || current.context !== context || current.role !== role || current.trade.delivered || current.trade.fundingPending ||
        ((rc2 || order.input) && current.trade.status !== 'ordered')) throw new Error('订单状态已变化，请刷新核对');
    signal.throwIfAborted();
  }
  async function inputStep(action, fields) {
    if (action === 'checkInput') return recheck();
    if (action !== 'inputReceived') throw Error('无效的输入传输操作');
    const response = await chain(action, { ...fields, fingerprint: trade.fingerprint, txId: trade.txId });
    if (response.status !== 'ordered' || !response.inputReceived) throw new Error('输入文件接收状态未同步，请刷新核对');
  }
  async function run({ progress, advance = order.input ? inputStep : chain, connected, meter }) {
    await recheck();
    const keys = await transferKeys(order);
    signal.throwIfAborted();
    const peer = await connectPeer({ role, signal, context, publicKey: keys.publicKey, iceServers: await host.iceServers(http()),
      exchange: message => host.exchange({ actor, tradeId, message }, http()) });
    try {
      connected?.();
      return await transferFile(peer.channel, { order, keys, peerKey: peer.peerKey, signal, advance, progress, meter });
    } finally { peer.close(); }
  }
  return { submit, chain, run, recheck };
}

export async function transferDialog({ modal, service, state, id, batch, reload, refundTicket, inspectCopy, signal: checkSignal }, host) {
  if (inspectCopy) {
    const t = state.trades.find(t => t.id === id && t.network === 'xctest2' && t.buyer === state.did);
    if (!t || (!disclosed(t) && !isConfirmed(t))) throw new Error('当前订单不可核验');
    const localId = buyerId(orderContext(t, t));
    const stored = await readLocal(localId);
    if (!stored) return '本机未找到副本，请在原设备上核对。';
    const details = await readSecret(localId, stored);
    if (!details.key) return '本机只保存了密文，尚无可用的解密副本。';
    await checkedFile(stored, details, t.delivery === 'result' ? t.resultFingerprint : t.fingerprint, checkSignal);
    return t.delivery === 'link' ? '本机链接指纹核验通过，远端可用性需另行确认。' : '本机副本可解密，文件指纹核验通过。';
  }
  if (refundTicket) {
    const ticket = await host.advance({ actor: state.did, tradeId: id, action: 'refundTicket' },
      AbortSignal.any([checkSignal, AbortSignal.timeout(15000)]));
    const link = document.createElement('a');
    link.download = 'refund-' + id + '.json';
    link.href = 'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(ticket, null, 2));
    link.click();
    return '已请求下载。请妥善保管，签退仍需原退款权限。';
  }
  if (batch) return batchDialog(modal, state, reload, (order, signal, options) =>
    session(service, host, order, signal).run(options));
  let order;
  try { order = orderOf(state, id); } catch { return reload(); }
  const { role, trade, listing, context, rc2, input, waiting, sourceId } = order;
  const buyer = role === 'buyer', saved = buyer && trade.delivered;
  const actor = state.did, fingerprint = listing.fingerprint;
  const refund = rc2 && buyer && trade.status === 'refundable' && !trade.refundNotice;
  const link = listing.delivery === 'link', result = listing.delivery === 'result';
  const payload = link ? '链接' : result ? '结果' : '原件';
  const automatic = rc2 && trade.status === 'ordered' && !trade.fundingPending && !waiting && state.automatic;
  const job = automatic && automatic.get(id);
  const title = refund ? '申请退款' : trade.fundingPending ? (buyer ? '继续锁款' : '拒绝订单')
    : automatic ? job?.stage === 'ready' ? '核验并付款' : '传输选项'
    : input ? (buyer ? '发送' : '接收') + '输入文件'
    : waiting ? (buyer ? '等待结果' : '准备结果') : saved ? link ? '查看链接' : result ? '下载结果' : '下载数据'
    : rc2 && trade.status === 'confirmed' ? '核验' + payload : (buyer ? '接收' : '发送') + (link || result ? payload : '数据');
  const handle = new AbortController(), { signal } = handle;
  const connection = session(service, host, order, signal);
  let objectURL, changed = false;
  modal.innerHTML = `<form class="transfer">
    <div class="row"><h2 id="dialog-title">${title}</h2>${action('close', '', icon('close') + '<span class="sr">关闭</span>', 'close')}</div>
    ${walletIdentity(state)}
    <div><h3>${esc(listing.title)}</h3><p>${buyer ? '卖家' : '买家'} · ${nameOf(state, buyer ? trade.seller : trade.buyer)} · ${money(trade.amount,state.chain)}</p>
    <small>订单 ${esc(rc2 ? trade.id : trade.txId)}</small> ${chatButton(state,buyer ? trade.seller : trade.buyer)}</div>
    <div class="steps"></div>
    <progress hidden max="100" aria-label="当前阶段进度"></progress><p class="transfer-status" role="status"></p>
    <small data-file-timing hidden></small>
    <div class="error" role="alert"></div><footer></footer></form>`;
  const form = modal.firstElementChild, find = sel => form.querySelector(sel);
  const steps = find('.steps'), footer = find('footer'), bar = find('progress'), status = find('.transfer-status');
  const meter = transferProgress(bar, status, find('[data-file-timing]'));
  const primary = text => `<button type="submit" class="primary">${text}</button>`;
  const cancelOrder = trade.status === 'ordered' || (buyer && trade.status === 'expired')
    ? `<button type="button" class="outline" data-cancel>${buyer ? '取消订单' : '拒绝订单'}</button>` : '';
  const back = action('close', '', '返回交易', 'outline');
  const stop = () => {
    handle.abort();
    if (objectURL) URL.revokeObjectURL(objectURL);
  };
  modal.addEventListener('close', () => {
    stop();
    if (changed) reload();
  }, { once: true });
  modal.showModal();

  function download(file) {
    meter.update('');
    bar.hidden = true;
    objectURL = URL.createObjectURL(file);
    const name = listing.title.replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 64) + file.name.slice(4);
    footer.innerHTML = `<a class="primary" download="${esc(name)}" href="${objectURL}">保存到本机</a>`;
    status.textContent = '已解密，数据指纹校验通过。请及时另存文件，清除网站数据会删除本机副本。';
  }

  function offerReport() {
    if (!rc2 || !buyer || !isConfirmed(trade) || saved || trade.issueReported) return;
    footer.insertAdjacentHTML('beforeend', '<button type="button" class="outline" data-report>反馈无法打开</button>');
    find('[data-report]').onclick = async event => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        if (!(await chain('reportIssue')).issueReported) throw new Error('反馈未确认，请刷新核对');
        button.remove();
        status.textContent = '已将无法打开的情况反馈给卖家。请双方协商处理，不会自动退款或计入评分。';
      } catch (e) {
        button.disabled = false;
        find('.error').textContent = e.message;
      }
    };
  }

  function failed(error) {
    if (signal.aborted) return;
    meter.reset();
    steps.replaceChildren();
    const note = rc2 && buyer && isConfirmed(trade) ? '货款已结清。请与卖家协商，系统不会自动退款。' : '';
    find('.error').textContent = (error.message || '连接失败，请重新连接') + note;
    footer.innerHTML = (changed ? '' : cancelOrder) + back;
    cancelButton();
    offerReport();
  }

  async function advance(action, digest, proof) {
    changed = true;
    const { status: phase, delivered } = await connection.submit({ txId: trade.txId, fingerprint: trade.fingerprint ?? fingerprint, action, digest, proof });
    const valid = action === 'cancel' ? phase === 'failed' : action === 'accept' ? phase === 'confirmed' && delivered
      : ['locked','confirmed'].includes(phase) && !delivered;
    if (!valid) throw new Error('订单状态未确认，请刷新核对');
  }

  function chain(action, fields) {
    if (!['verify', 'open', 'custodyKey', 'cloudReceiver'].includes(action)) changed = true;
    return connection.chain(action, fields);
  }

  function cancelButton() {
    const cancel = find('[data-cancel]');
    if (!cancel) return;
    cancel.onclick = async () => {
      if (job) automatic.pause(id);
      footer.replaceChildren();
      try {
        if (!rc2) await advance('cancel');
        else if ((await chain('cancel')).status !== 'failed') throw new Error('尚未取消，请刷新核对');
        await partials.clear(buyerId(context)).catch(() => {});
        if (buyer && input) await removeLocal(context).catch(() => {});
        if (!buyer && !rc2 && !result) await removeLocal('outgoing:' + context).catch(() => {});
        if (!signal.aborted) modal.close();
      } catch (e) { failed(e); }
    };
  }

  function checkout({ fields } = {}) {
    const expired = trade.status === 'expired';
    const roles = ['claimant', 'refundSigner', 'refundDestination', 'refundController'];
    if (!roles.every(role => nonblank(trade.permissions?.[role]))) throw new Error('原单领取或退款权限不完整，已停止签字。');
    bar.hidden = true;
    status.textContent = '';
    if (refund) {
      steps.innerHTML = `<p>已超过领取期限。确认后将核对原锁并申请退回本金 ${money(trade.amount,state.chain)}。已付手续费不退，以链上确认结果为准。</p>`;
    } else {
      const total = buyerTotal(trade.amount, trade);
      if (total == null) throw new Error('费用待核实，已停止锁款。');
      const range = settlementRangeIssue(total, trade.maxTotal);
      if (range) throw new Error(range + '，已停止锁款。');
      if (trade.maxTotal && total > BigInt(trade.maxTotal)) throw new Error('超出需求含费上限，已停止锁款。');
      steps.innerHTML = `${deliveryEvidence(listing, { verifiedDigest: fields.digest })}
        ${sampleButton(listing, true)}
        <div class="notice">未完整验包。领取交易确认即结清，开包失败或质量问题不会自动退款。请勿清除本机数据。</div>
        <p>卖家实收 ${money(trade.sellerNet,state.chain)} · 佣金 ${money(trade.commission,state.chain)}<br>
          备款费 ${money(trade.fundingFee ?? 0,state.chain)} · 锁款费 ${money(trade.lockFee,state.chain)} · 结算费 ${money(trade.settleFee,state.chain)}<br>
          ${trade.maxTotal ? '含费上限 ' + money(trade.maxTotal,state.chain) + '<br>' : ''}
          <strong>本单含费总支出 ${money(total,state.chain)}</strong></p>
        <small>以锁款块为起点，第 6 至 36 块可领取。第 37 块起如仍未领取，原退款方可签字退款。</small>
        ${expired ? '<p>上次锁款已错过指定区块。继续将重新核验并签字。</p>' : ''}`;
    }
    if (state.chain?.plugin) {
      const next = refund ? '请在钱包插件中核对并批准退款。' :
        trade.fundingPending || expired ? '本次仅签署锁款交易，复用原备款。' :
          state.chain.team ? (state.chain.walletAccount
            ? '直接使用钱包可用余额。请核对金额和找零，备款到账后在原订单确认锁款。取消订单不退备款费。'
            : '要使用领取的测试币，请升级团队钱包并重新登录。原订单可继续使用已备资金。') :
            '请先在钱包插件中备款，再单独确认锁款。备款后取消订单仍需支付备款费。';
      steps.append(Object.assign(document.createElement('p'), {textContent:next}));
    } else if (state.chain?.team) {
      const next = refund ? '由原退款账户签名退回本金，结算费用已包含在原锁款中。' :
        trade.fundingPending || expired ? '本次仅签署锁款交易，复用原备款。' :
          '确认后由当前本机账户签名并提交备款和锁款。备款待确认时，需回到原单继续。';
      steps.append(Object.assign(document.createElement('p'), {textContent:next}));
    }
    steps.insertAdjacentHTML('beforeend', permissionsView(trade) + tradeNotices(trade, state.chain));
    footer.innerHTML = cancelOrder + `<button type="button" class="primary" data-pay>${refund ? '确认申请退款' : expired ? '确认重新锁款' : state.chain?.plugin && !trade.fundingPending ? '用插件备款' : '确认锁款'}</button>`;
    cancelButton();
    const pay = find('[data-pay]');
    if (!state.chain?.plugin && state.chain?.team && !refund && !expired && !trade.fundingPending && fields) {
      import('./extension-funding.js').then(async ({ canFund, fundingProposal, fundWithExtension }) => {
        const ready = await canFund(signal);
        if (!ready || signal.aborted || !footer.contains(pay)) return;
        const external = document.createElement('button');
        external.type = 'button';
        external.className = 'outline';
        external.dataset.extensionFund = '';
        external.textContent = '用 Chrome 钱包备款';
        pay.textContent = '用工作台钱包付款';
        footer.insertBefore(external,pay);
        external.onclick = async () => {
          footer.replaceChildren();
          status.textContent = '正在核对本单成交摘要和买家收款账户…';
          try {
            const proposal = await fundingProposal(trade,service,chain,fields,signal);
            const message = document.createElement('div');
            message.className = 'notice';
            message.style.overflowWrap = 'anywhere';
            message.textContent = '扩展将向本单买家市场账户备款。确认后还需由买家继续锁款。取消或退款后，资金留在该市场账户。请核对地址与摘要。';
            for (const text of ['市场地址 '+proposal.marketAddress,'地址末六位 '+proposal.marketAddress.slice(-6),'成交摘要 '+proposal.termsHash]) {
              const line = document.createElement('p');
              line.textContent = text;
              message.append(line);
            }
            steps.append(message);
            status.textContent = '请在扩展中核对金额、收款地址和原订单。';
            footer.innerHTML = back + '<button type="button" class="primary" data-extension-approve>前往扩展确认</button>';
            find('[data-extension-approve]').onclick = async () => {
              footer.replaceChildren();
              status.textContent = '请在 Chrome 扩展内确认。请保留本页，勿重复备款。';
              try {
                const receipt = await fundWithExtension(proposal,chain,fields,signal);
                steps.replaceChildren();
                status.textContent = paymentNotice(receipt,false,payload) + ' 备款交易号 ' + receipt.txId;
                footer.innerHTML = back;
                form.dataset.waitFor = trade.id;
              } catch (e) { failed(e); }
            };
          } catch (e) { failed(e); }
        };
      }).catch(() => {}); // Archived team integration is optional.
    }
    pay.onclick = async () => {
      footer.replaceChildren();
      status.textContent = state.chain?.plugin ? '请在钱包插件中核对金额和交易详情。' : '正在提交，请勿重复操作…';
      try {
        const result = await chain(refund ? 'refund' : 'lock', fields);
        status.textContent = paymentNotice(result, refund, payload);
        if (result.status === 'fundingPending') {
          footer.innerHTML = cancelOrder + back;
          if (state.chain?.plugin) {
            pay.textContent = '继续锁款';
            status.textContent = state.chain.team
              ? '备款已提交，等待团队链出块。确认后点击「继续锁款」，无需重复备款。备款交易号 ' + result.txId
              : '已备款，尚未锁款。请核对交易号后继续。' + result.txId;
          }
          footer.append(pay);
          cancelButton();
          return;
        }
        if (!['confirmed','refunded'].includes(result.status)) {
          form.dataset.waitFor = trade.id;
          if (state.chain?.plugin && state.chain.team) status.textContent += ' 交易号 ' + result.txId;
        }
        steps.replaceChildren();
        footer.innerHTML = action('close', '', '返回交易', 'primary');
      } catch (e) {
        failed(e.name === 'TimeoutError' ? new Error('交易提交结果尚未确认，请返回交易刷新，核对链上状态后再操作。') : e);
      }
    };
  }

  async function resume(packet) {
    const localId = buyerId(context);
    status.textContent = ['ordered','expired'].includes(trade.status) ? '正在复核本机密文和专属钥匙包…' : '正在解密并核对指纹…';
    const details = await readSecret(localId, packet);
    if (['ordered','expired'].includes(trade.status)) {
      if (await digest(packet.cipher, signal, meter) !== packet.digest) throw new Error('本机密文已变化，已停止锁款');
      meter.update('正在核对本单签名和凭证');
      const fields = await commitments(context, packet, details);
      await chain('verify', fields);
      return checkout({ fields });
    }
    let file;
    if (details.key) file = await checkedFile(packet, details, fingerprint, signal, meter);
    else {
      const result = await chain('open');
      if (result.status !== 'confirmed') throw new Error('领取尚未确认，请刷新核对');
      const opened = await openOrder(order, packet, details, result.secret, signal, meter);
      file = opened.file;
      meter.update('正在保存本机加密副本');
      await measure(meter, 'io', () => cacheFile(localId, packet, opened.saved));
    }
    signal.throwIfAborted();
    if (link) return showLink(file, packet);
    if (trade.status === 'confirmed' && !trade.delivered) {
      try {
        const result = await chain('accept', { digest: packet.digest });
        if (!result.delivered || result.status !== 'confirmed') throw new Error();
      } catch {
        find('.error').textContent = payload + '已核验，签收记录尚未同步。请稍后重新打开。';
      }
    }
    if (!signal.aborted) download(file);
  }

  async function showLink(file, packet) {
    bar.hidden = true;
    const url = esc(await file.text());
    signal.throwIfAborted();
    steps.innerHTML = `<p>链接地址已核验。请核对域名和访问权限，检查远端内容后再签收。勿输入密码或运行不明文件。</p>
      <a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;
    status.textContent = saved ? '已签收' : '尚未签收，远端文件内容与有效期由卖家负责。';
    footer.innerHTML = back + (saved ? '' : '<button type="button" class="primary" data-accept>确认链接可用并签收</button>');
    if (saved) return;
    offerReport();
    find('[data-accept]').onclick = async e => {
      e.target.disabled = true;
      try {
        if (rc2) {
          const receipt = await chain('accept', { digest: packet.digest });
          if (receipt.status !== 'confirmed' || !receipt.delivered) throw new Error('签收尚未确认');
        } else await advance('accept', packet.digest, (await readSecret(buyerId(context), packet)).proof);
        status.textContent = '已签收';
        footer.innerHTML = back;
      } catch (error) { failed(error); }
    };
  }

  function inputDownload(file) {
    objectURL = URL.createObjectURL(file);
    return `<a download="输入文件${esc(file.name.slice(4))}" href="${objectURL}">下载输入文件</a>
      <small>请先检查文件安全性，不要直接运行买家提供的程序、脚本或宏。</small>`;
  }

  async function prepareResult() {
    steps.innerHTML = `<p>分析请求 · ${esc(trade.analysis)}</p>`;
    if (buyer) {
      form.dataset.waitFor = trade.id;
      status.textContent = '尚未锁款，请等待卖家准备结果。';
      footer.innerHTML = cancelOrder + back;
    } else {
      if (trade.inputFingerprint) {
        const file = await localFile(buyerId(inputContext(trade)), trade.inputFingerprint, signal).catch(() => null);
        signal.throwIfAborted();
        steps.insertAdjacentHTML('beforeend', file ? inputDownload(file) : '<small>请在原接收设备查看买家输入文件。</small>');
      }
      steps.insertAdjacentHTML('beforeend', `<label>选择最终结果文件（最多 2 GiB）<input required type="file"></label>
        <small>请自行处理并核对内容。仅发送所选结果，勿包含原始数据或隐私。确认后本单不能替换文件。</small>`);
      footer.innerHTML = cancelOrder + primary('确认结果文件');
    }
    cancelButton();
  }

  async function commitResult(file) {
    const fp = await fingerprintOf(file, 'sha256', signal, null, meter);
    const kind = trade.fingerprint.split(':')[0];
    if ((kind === 'sha256' ? fp : await fingerprintOf(file, kind, signal, null, meter)) === trade.fingerprint) {
      throw new Error('不能将挂单原件作为结果交付，请另选处理后的文件');
    }
    await saveLocalFile(file, fp, actor, resultId({ ...trade, resultFingerprint: fp }), signal, meter);
    meter.update('正在登记结果指纹');
    const receipt = await chain('prepareResult', { txId: trade.txId, fingerprint: trade.fingerprint, resultFingerprint: fp });
    if (receipt.status !== 'ordered' || receipt.resultFingerprint !== fp) throw new Error('结果未确认，请刷新核对');
    modal.close();
  }

  async function start() {
    signal.throwIfAborted();
    steps.replaceChildren();
    status.textContent = '等待' + (buyer ? '卖家' : '买家') + '上线，请保持此窗口打开…';
    footer.innerHTML = action('close', '', '停止连接', 'outline');
    const file = await connection.run({ meter, advance: input ? undefined : rc2 ? chain : advance,
      connected() { status.textContent = '双方已连接，正在准备订单密文并核对续传位置…'; },
      progress(offset, size) {
        bar.hidden = false;
        bar.value = 100 * offset / size;
        status.textContent = offset === size ? (input ? '正在核对输入文件…' : rc2 ? '正在核对密文、专属钥匙包和本单签名…' : '正在核验密文、交付密钥并等待签收…')
          : '正在传输密文 · ' + Math.floor(bar.value) + '% · ' + (size / 1048576).toFixed(2) + ' MiB';
      },
    });
    signal.throwIfAborted();
    bar.hidden = true;
    changed = true;
    footer.innerHTML = action('close', '', '完成', 'primary');
    if (input) {
      status.textContent = buyer ? '卖家已收到输入文件。请等待处理，当前尚未锁款。' : '输入文件已核验。请下载并自行处理，返回交易后可准备结果。';
      if (!buyer) steps.innerHTML = inputDownload(file);
      else await removeLocal(context).catch(() => {});
    } else if (rc2) {
      if (buyer) return checkout(file);
      status.textContent = '本单资料已发给买家，可下线。货款状态请在「我的交易」核对。';
    } else if (link) {
      if (buyer) await showLink(file, await readLocal(buyerId(context)));
      else status.textContent = '链接已交付，请等待买家核对后签收。';
    } else if (buyer) download(file);
    else {
      const current = orderOf(await service.read(), id);
      if (current.context !== context || !current.trade.delivered) throw new Error('未确认签收，请刷新交易状态');
      status.textContent = '买家已校验数据并签收。';
    }
  }

  let local, cloud;
  const canCloud = rc2 && trade.status === 'ordered' && listing.delivery === 'key' && fingerprint.startsWith('dataset-v1:');
  const cloudSubmit = () => back + primary(buyer ? '核验密文' : '签单并发送地址');
  async function startCloud() {
    if (job) automatic.pause(id);
    await connection.recheck();
    cloud = await (buyer ? cloudPurchase : cloudSale)(order, chain, signal, meter);
    bar.hidden = true;
    meter.update('');
    signal.throwIfAborted();
    status.textContent = '';
    if (!cloud) {
      steps.innerHTML = buyer
        ? '<p>已登记本机接收公钥，可下线。卖家发送后，请用本浏览器再次选择「云盘密文」接收。请勿清除网站数据。</p>'
        : '<p>请先让买家在本单选择「云盘密文」登记接收公钥，之后再回来生成密文。无需同时在线。</p>';
      footer.innerHTML = cancelOrder + back;
      cancelButton();
      return;
    }
    if (buyer) {
      steps.innerHTML = `<p>核对域名后自行下载密文（${cloud.size} 字节），再选择下载的文件。请勿执行文件或向陌生网站提供密码。</p>
        <a href="${esc(cloud.url)}" target="_blank" rel="noopener noreferrer">${esc(cloud.url)}</a>
        <label>选择本单密文（.dsenc）<input required type="file"></label>
        <small>请选择卖家从本单下载的社区密文。不能用 MindPack 生成的 .mpenc 或原件 ZIP 替代。链接失效可请卖家重新发送。核验通过后还需手动确认锁款。</small>`;
    } else {
      objectURL = URL.createObjectURL(cloud.file);
      steps.innerHTML = `<p>仅将下方的 .dsenc 密文上传至自己的云盘，并授权本单买家下载。请勿上传原件。</p>
        <a download="${esc(trade.id)}.dsenc" href="${objectURL}">下载本单密文</a>
        <label>密文分享地址<input required type="url" autocomplete="off" maxlength="2048" placeholder="https://"></label>
        <small>地址和钥匙包会加密给买家，秘密将加密交给领款服务。锁款前可在原浏览器重发同一份密文的新地址。</small>`;
    }
    footer.innerHTML = cloudSubmit();
  }

  form.onsubmit = async e => {
    e.preventDefault();
    e.stopPropagation();
    if (!find('footer [type=submit]')) return;
    footer.replaceChildren();
    find('.error').textContent = '';
    if (cloud) {
      try {
        status.textContent = buyer ? '正在核对本单密文和钥匙包…' : '正在签单并加密发送下载资料…';
        await connection.recheck();
        if (buyer) return checkout(await cloud.receive(find('[type=file]').files[0]));
        await cloud.publish(find('[type=url]').value);
        steps.replaceChildren();
        status.textContent = '已发送加密地址和钥匙包，可下线。请保持云盘密文可下载，等待买家核验并锁款。';
        footer.innerHTML = back;
      } catch (error) {
        if (signal.aborted) return;
        meter.reset();
        find('.error').textContent = error.message;
        footer.innerHTML = cloudSubmit();
      }
      return;
    }
    try {
      status.textContent = '正在核对文件并在本机加密，请保持窗口打开…';
      if (waiting) return await commitResult(find('[type=file]').files[0]);
      if (input && buyer) await stageInput(trade, find('[type=file]')?.files[0], signal, meter);
      if (!input && !buyer && !local) {
        let raw;
        if (link) raw = (await linkFile(find('[type=url]').value)).file;
        else {
          const sources = [...form.querySelectorAll('[type=file]')].filter(el => el.files.length);
          if (sources.length !== 1) throw new Error('请选择一组文件或一个文件夹');
          const files = sources[0].files;
          raw = files.length === 1 && !files[0].webkitRelativePath ? files[0] : await datasetFile(files, signal, meter);
        }
        await saveLocalFile(raw, fingerprint, actor, sourceId, signal, meter);
      }
      if (canCloud && e.submitter?.hasAttribute('data-cloud')) await startCloud();
      else if (automatic) {
        automatic.resume(id);
        changed = true;
        modal.close();
      }
      else await start();
    } catch (e) { failed(e); }
  };

  try {
    if (refund) return checkout();
    if (!buyer && trade.fundingPending) {
      steps.innerHTML = '<p>买家已提交备款，尚未锁款。拒绝订单后买家无法继续锁款，已付备款费不退。</p>';
      footer.innerHTML = cancelOrder + back;
      return cancelButton();
    }
    if (waiting) return await prepareResult();
    if (input) {
      steps.innerHTML = `<p>分析请求 · ${esc(trade.analysis)}</p>
        <p>请双方保持在线。仅传输本单输入文件，不锁款。连接中断后可重新连接续传。</p>
        ${buyer ? '<small>发送后卖家可以读取文件，取消订单也无法撤回。请确认有权提供该文件。</small>' : ''}`;
      if (buyer && !await hasInput(trade)) {
        steps.insertAdjacentHTML('beforeend', '<label>请重新选择下单时的输入文件<input type="file" required></label>');
      }
      footer.innerHTML = cancelOrder + (automatic ? find('[type=file]') ? primary('关联原文件') : back : primary(buyer ? '连接并发送' : '开始接收'));
      cancelButton();
      return;
    }
    local = await readLocal(buyer ? buyerId(context) : sourceId);
    if (signal.aborted) return;
    if (rc2 && buyer && (local || trade.fundingPending || trade.status !== 'ordered')) {
      if (!local) throw new Error('本机缺少本单资料，请使用原接收设备。');
      return await resume(local);
    }
    if (buyer && link && local) return await showLink(await localFile(buyerId(context), fingerprint), local);
    if (saved) {
      if (!local) throw new Error('此浏览器没有已签收的副本，请在原接收设备上查看。');
      status.textContent = '正在解密并核对指纹…';
      const file = await checkedFile(local, await readSecret(buyerId(context), local), fingerprint, signal, meter);
      if (!signal.aborted) download(file);
      return;
    }
    const pack = fingerprint.startsWith('dataset-v1:');
    const associate = link ? '<label>请重新输入原链接<input type="url" autocomplete="off" required maxlength="2048"></label>' :
      `<label>本机无加密副本，请重新关联${pack ? '原 ZIP 或全组文件' : payload}<input type="file" ${pack ? 'multiple' : 'required'}></label>
        ${pack ? '<label>或重新选择原文件夹<input type="file" webkitdirectory multiple></label>' : ''}`;
    steps.innerHTML = `<p>直传需双方同时在线，系统会按订单自动配对。${relayOnly ? '本站仅通过中继转发密文，中继不可用时停止连接。' : '连接会交换网络地址，优先直连，必要时经配置的中继转发密文。'}中断后双方重新连接可续传。</p>
      ${canCloud ? '<p>也可选择云盘密文，无需同时在线。买家先登记本机公钥，卖家再上传本单密文并加密发送地址。</p>' : ''}
      ${rc2 ? '<small>xctest2 测试链。请仅使用无敏感信息的测试资料。</small>' : host.demo ? '<small>演示身份可切换。传输真实文件，锁款与结算为模拟，请只用测试数据。</small>' : ''}
      ${!buyer && link ? '<p>仅加密传输链接，不下载远端文件。解密后由买家自行核实并签收。</p>' : ''}
      ${!buyer && result ? '<p>仅交付本单结果文件，不传输卖家原件。</p>' : ''}
      ${buyer ? deliveryEvidence(listing, { chain: rc2 }) +
        (rc2 ? '<p>接收后请核对验包结果及费用。备款和锁款需分别确认。</p>' : link ? '' : '<p>解密并核对指纹后自动签收。</p>') :
        (local ? '' : associate) +
        (rc2 ? permissionsView(trade) + '<small>发送时将为本单签名，并向领款服务加密提交一次性秘密。请核对订单和买家。</small>' : '<small>请核对买家。交付后，明文无法收回。</small>')}`;
    footer.innerHTML = cancelOrder + (automatic ? (!buyer && !local && !trade.cloudStatus ? primary('关联原文件') : back)
      : primary(buyer ? '开始接收' : '连接并发送'));
    if (canCloud) footer.insertAdjacentHTML('beforeend', '<button type="submit" class="outline" data-cloud>云盘密文</button>');
    if (buyer && local) {
      steps.innerHTML = '<p>本机已有校验通过的副本。可直接补签收据，若凭据已失效，请双方重新连接。</p>';
      footer.insertAdjacentHTML('beforeend', '<button type="button" data-retry class="soft">重新签收</button>');
      find('[data-retry]').onclick = async () => {
        footer.replaceChildren();
        try {
          const secret = await readSecret(buyerId(context), local);
          const file = await checkedFile(local, secret, fingerprint, signal, meter);
          await advance('accept', local.digest, secret.proof);
          await partials.clear(buyerId(context)).catch(() => {});
          if (!signal.aborted) download(file);
        } catch (e) { failed(e); }
      };
    }
    cancelButton();
  } catch (e) { failed(e); }
}
