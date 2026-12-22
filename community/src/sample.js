import { MAX_READ_BYTES } from './source.js';

export const MAX_SAMPLE_BYTES = 2 * 1024 * 1024;

// 用百分之一百分点作整数计算，结果只向下取整，避免小样本比设定公开得更多。
export function sampleCount(total, rate) {
  const units = Math.round(rate * 100);
  if (!Number.isFinite(rate) || units / 100 !== rate || units < 1 || units >= 10000) {
    throw new Error('抽样比例须在 0.01% 到 99.99% 之间，最多两位小数');
  }
  if (!Number.isSafeInteger(total) || total < 2 || total > MAX_READ_BYTES) throw new Error('可抽样的数据不足，无法只展示部分内容');
  const count = Math.floor(total * units / 10000);
  if (!count) throw new Error('当前比例不足一个抽样单位，请调高比例或关闭展示');
  return count;
}

export function sampleInfo({ rate, unit, count, total }) {
  if (!['条', '行', '字节', '字符'].includes(unit) || sampleCount(total, rate) !== count) throw new Error('样本数量与比例不符');
  return { rate, unit, count, total };
}

export function checkedSample(value) {
  const info = sampleInfo(value);
  if (typeof value.text !== 'string' || !value.text.length || !value.text.isWellFormed() || value.text.includes('\0') ||
      new TextEncoder().encode(value.text).length > MAX_SAMPLE_BYTES) throw new Error('样本为空或超过 2 MiB，请调整比例');
  return { ...info, text: value.text };
}

export function sampleLabel({ rate, unit, count, total }) {
  return `抽样比例 ${rate}% · 已选 ${count} / ${total} ${unit}` + (unit === '字节' ? '（十六进制）' : '');
}
