// 仅接收本机 MindPack 请求。身份、可用资产和最终授权均由社区页面决定。
import { datasetFile, fingerprintOf, MAX_FILE_BYTES } from './fingerprint.js';
import { isDatasetZip } from './dataset-members.js';
import { identityIssue, prepare } from './community.js';
import { MAX_READ_BYTES } from './source.js';
import { mindPackOrigin } from './mindpack-entry.js';

const fail = () => { throw new Error('MindPack 草稿无效，请检查原件、指纹和挂单字段后重新交接'); };

export async function mindPackDraft(state, data) {
  const { asset, listDraft = {}, sampleRate } = data ?? {};
  let file = data?.file;
  if (!asset || !listDraft || !state.canSaveAsset || identityIssue(state) || data.importTxId !== undefined) fail();
  if (file) {
    if (!(file instanceof File) || data.members || !asset.fingerprint || file.size > MAX_FILE_BYTES ||
        !await isDatasetZip(file)) fail();
  } else {
    if (!Array.isArray(data.members) || !data.members.every(f => f instanceof File && !f.webkitRelativePath)) fail();
    file = await datasetFile(data.members);
  }
  const fingerprint = await fingerprintOf(file, 'dataset-v1');
  if (asset.fingerprint !== undefined && asset.fingerprint !== fingerprint) fail();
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
      typeof price !== 'string' || (price && !/^[1-9]\d*$/.test(price)) ||
      typeof evidence !== 'string' || evidence.length > 500) fail();
  if (importTxId !== undefined && (!state.chain || typeof importTxId !== 'string' ||
      !/^[a-f0-9]{64}$/.test(importTxId) || !price || !asset.fingerprint)) fail();
  if (sampleRate != null && (file.size > MAX_READ_BYTES || !Number.isFinite(sampleRate) ||
      sampleRate < 0.01 || sampleRate > 99.99 || Number(sampleRate.toFixed(2)) !== sampleRate)) fail();
  return { asset:checked, file, existing:!!previous, terms:{ price, license, mode, delivery, evidence }, sampleRate, importTxId };
}

export async function receiveMindPack(state) {
  const nonce = location.hash.slice('#handoff='.length);
  history.replaceState(null, '', location.pathname);
  const source = window.opener;
  window.opener = null;
  if (!source || !/^[a-f0-9]{32}$/.test(nonce)) fail();
  const origin = mindPackOrigin(location.origin);
  const team = state.chain?.team === true;
  const teamPort = state.chain?.plugin === true ? '4178' : '4197';
  if (!origin || (location.port === '4197' && !team) ||
      (team && (location.port !== teamPort || state.chain.isolated !== false)) ||
      (!team && state.chain?.plugin === true && (location.port !== '4179' || state.chain.isolated !== true))) fail();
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
      timeout = setTimeout(() => reject(new Error('交接超时，请从本机 MindPack 重新发起')), 60000);
      port1.onmessage = e => {
        port1.onmessage = null;
        if (e.data?.nonce !== nonce) return reject(new Error('交接凭证无效'));
        resolve(e.data);
      };
      source.postMessage({ type:'ds-ready/1', nonce }, origin, [port2]);
    });
    const draft = await mindPackDraft(state, data);
    return { ...draft, handoff:{ finish } };
  } catch (error) {
    finish({ status:'rejected' });
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
