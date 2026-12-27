import { fingerprintOf } from './fingerprint.js';
import { deliveryURL } from './source.js';
import { readLocal, readSecret, checkedFile, saveLocalFile, hasLocal } from './vault.js';

export const inputContext = t => JSON.stringify(['ds-input-v1', t.id, t.buyer, t.seller, t.inputFingerprint]);
export const resultId = t => JSON.stringify(['result', t.id, t.seller, t.resultFingerprint]);

export async function linkFile(value) {
  const url = deliveryURL(typeof value === 'string' ? value.trim() : value);
  const file = new File([url], 'link.txt', { type: 'text/plain' });
  return { file, fingerprint: await fingerprintOf(file, 'link-v1') };
}

// 下单只交指纹。取得订单号后才在本机留一份按订单加密的输入。
export async function prepareInput(input, listing, meter) {
  const file = input.buyerFile;
  delete input.buyerFile;
  if (!file?.name) return;
  if (listing?.delivery !== 'result' || !input.analysis?.trim()) throw new Error('请先确认结果订单和分析要求');
  const inputFingerprint = input.inputFingerprint = await fingerprintOf(file, 'sha256', undefined, null, meter);
  return id => stageInput({ id, buyer: input.actor, seller: listing.seller, inputFingerprint }, file, undefined, meter);
}

export async function localFile(id, fingerprint, signal) {
  const stored = await readLocal(id);
  if (!stored) throw new Error('此设备缺少本单文件，请在原设备上操作。');
  return checkedFile(stored, await readSecret(id, stored), fingerprint, signal);
}

export const hasInput = trade => hasLocal(inputContext(trade));

export async function stageInput(trade, file, signal, meter) {
  if (!trade.id) throw new Error('缺少订单编号');
  if (await hasInput(trade)) return;
  if (!file) throw new Error('请重新选择下单时的输入文件');
  await saveLocalFile(file, trade.inputFingerprint, trade.buyer, inputContext(trade), signal, meter);
}
