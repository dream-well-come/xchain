// 工具只交接草稿。身份、可用资产和最终授权均由社区页面决定。
import { datasetFile, fingerprintOf, MAX_FILE_BYTES } from './fingerprint.js';
import { isDatasetZip } from './dataset-members.js';
import { identityIssue, prepare } from './community.js';
import { MAX_READ_BYTES } from './source.js';
import { canAskForTool, handoffOrigin } from './mindpack-entry.js';
import { purchasedFileLookup, resale } from './rights.js';
import { maxMoney } from './coins.js';

const fail = () => { throw new Error('MindPack 或工具草稿无效，请核对来源、原件、指纹和挂单字段'); };

export async function mindPackDraft(state, data) {
  const { asset, listDraft = {}, sampleRate } = data ?? {};
  let file = data?.file;
  if (!asset || typeof asset !== 'object' || !listDraft || typeof listDraft !== 'object' ||
      !state.canSaveAsset || identityIssue(state) || data.importTxId !== undefined) fail();
  if (file !== undefined) {
    if (!(file instanceof File) || data.members !== undefined || !asset.fingerprint || file.size > MAX_FILE_BYTES ||
        !await isDatasetZip(file)) fail();
  } else {
    if (!Array.isArray(data.members) || data.members.length >= 65535 ||
        !data.members.every(f => f instanceof File && !f.webkitRelativePath)) fail();
    file = await datasetFile(data.members);
  }
  const fingerprint = await fingerprintOf(file, 'dataset-v1');
  if (asset.fingerprint !== undefined && asset.fingerprint !== fingerprint) fail();
  const purchased = await purchasedFileLookup(state)(file, fingerprint);
  if (purchased && resale(state, purchased)?.blocked) throw Error('当前身份无权转售该数据，请核对许可');
  const { title, tags, summary } = asset;
  const previous = state.assets.find(a => a.owner === state.did && a.fingerprint === fingerprint);
  const { level = previous?.level ?? 'processed' } = asset;
  if (previous && previous.level !== level) throw new Error('原始或已整理的等级与已有资产不符，请核对原挂单');
  const draft = { owner: state.did, fingerprint, level,
    title: listDraft.title ?? title, tags: listDraft.listingTags ?? tags, summary: listDraft.summary ?? summary };
  // 仅取公开字段。即使复用已登记资产也校验本次草稿，不覆盖原资产。
  const checked = prepare({ ...state, assets: [] }, { ...draft, type:'asset', actor:state.did }).asset;
  const { price = '', license = 'use', mode = 'bundle', delivery = 'key', importTxId, evidence = '' } = listDraft;
  if (mode !== 'bundle' || delivery !== 'key' || !['use','train','resell'].includes(license) ||
      typeof price !== 'string' || (price && (!/^[1-9]\d{0,15}$/.test(price) || BigInt(price) > maxMoney)) ||
      typeof evidence !== 'string' || evidence.length > 500) fail();
  if (importTxId !== undefined && (!state.chain || typeof importTxId !== 'string' ||
      !/^[a-f0-9]{64}$/.test(importTxId) || !price || !asset.fingerprint)) fail();
  if (sampleRate != null && (file.size > MAX_READ_BYTES || !Number.isFinite(sampleRate) ||
      sampleRate < 0.01 || sampleRate > 99.99 || Number(sampleRate.toFixed(2)) !== sampleRate)) fail();
  return { asset:checked, file, existing:!!previous, terms:{ price, license, mode, delivery, evidence }, sampleRate, importTxId };
}

// The fragment names a proposed origin. The browser enforces it when delivering the port.
async function confirmTool(origin, until) {
  const modal = document.createElement('dialog');
  modal.setAttribute('aria-labelledby','tool-request');
  modal.innerHTML = `<form method="dialog"><h2 id="tool-request">接收外部工具的草稿？</h2>
    <code class="notice" dir="ltr"></code>
    <p>请核对完整网址。仅本次接收草稿和原件，不向工具发送 DID 或钱包资料。发布仍需你核对并签名，工具可收到结果和公开的挂单或交易编号。</p>
    <footer><button type="button" class="outline" autofocus>取消</button>
    <button type="button" class="primary">仅本次接收</button></footer></form>`;
  modal.querySelector('code').textContent = origin;
  document.querySelector('#community').append(modal);
  const cancel = () => modal.close();
  let timer;
  try {
    const accepted = await new Promise(resolve => {
      modal.querySelector('.outline').onclick = cancel;
      modal.querySelector('.primary').onclick = e => {
        if (modal.open && e.isTrusted && navigator.userActivation?.isActive && !document.hidden) resolve(true);
      };
      modal.onclose = () => resolve(false);
      window.addEventListener('pagehide',cancel);
      timer = setTimeout(cancel, until - Date.now());
      modal.showModal();
    });
    if (Date.now() >= until) throw Error('交接超时，请从工具重新发起');
    if (!accepted) throw Error('已取消接收工具草稿');
  } finally {
    clearTimeout(timer);
    window.removeEventListener('pagehide',cancel);
    modal.close();
    modal.remove();
  }
}

export async function receiveMindPack(state) {
  const match = /^#handoff=([a-f0-9]{32})(?:&tool=([^&]{1,900}))?$/.exec(location.hash);
  history.replaceState(null, '', location.pathname);
  const source = window.opener;
  window.opener = null;
  if (!source || source.closed || !match || window.top !== window.self) fail();
  const [, nonce, selector] = match;
  let selected;
  try { selected = selector && decodeURIComponent(selector); } catch { fail(); }
  let origin = handoffOrigin(location.origin, selected);
  const until = Date.now() + 60000;
  const seed = location.protocol === 'https:';
  const { team, plugin, isolated } = state.chain ?? {};
  if (!state.did || state.canSaveAsset !== true || identityIssue(state)) fail();
  if (seed) {
    if (team !== true || plugin !== true || isolated !== false) fail();
    if (!origin && canAskForTool(location.origin, selected)) {
      await confirmTool(selected, until);
      origin = selected;
    }
  } else if ((location.port === '4197' && !team) ||
      (team && (location.port !== (plugin ? '4178' : '4197') || isolated !== false)) ||
      (!team && plugin && (location.port !== '4179' || isolated !== true))) fail();
  if (!origin || source.closed || Date.now() >= until) fail();
  const { port1, port2 } = new MessageChannel();
  let done = false;
  function finish({ status, txId, listingId }) {
    if (done) return;
    done = true;
    // 旧版 MindPack 用 confirmed 表示发布成功，链下挂单仅返回挂单编号。
    port1.postMessage(status === 'saved' && listingId ? { status:'confirmed', listingId } : { status, txId });
    port1.close();
  }
  let timeout;
  try {
    // 一次性端口只交给发起页，后续消息无需在 window 上监听。
    const data = await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('交接超时，请从工具重新发起')), until - Date.now());
      port1.onmessageerror = () => reject(new Error('无法读取交接文件'));
      port1.onmessage = e => {
        port1.onmessage = null;
        if (Date.now() >= until || e.data?.nonce !== nonce) return reject(new Error('交接凭证无效'));
        resolve(e.data);
      };
      source.postMessage({ type:'ds-ready/1', nonce }, origin, [port2]);
    });
    const draft = await mindPackDraft(state, data);
    return { ...draft, handoff:{ finish, origin } };
  } catch (error) {
    finish({ status:'rejected' });
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
