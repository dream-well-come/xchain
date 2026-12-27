import { fileFingerprint, nonblank } from './trade.js';

// 仅校验本机目录的公开来源地址。
function catalogUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const text = value.trim();
  if (!/^https:\/\/[^/]/i.test(text) || /[\s\\\x00-\x1f\x7f]/.test(text)) return null;
  const url = URL.parse(text);
  if (!url || url.username || url.password || url.href.length > 2048) return null;
  const host = url.hostname.replace(/\.$/, '');
  if (!host.includes('.') || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)) ||
      /\.(?:\d+|localhost|local|internal|localdomain|lan|home|arpa)$/.test(host)) return null;
  const privateKey = /(?:^|[-_])(?:token|signature|sig|credential|password|pwd|secret|key|auth|accesskeyid)$/i;
  for (const key of [...url.searchParams.keys(), ...new URLSearchParams(url.hash.slice(1)).keys()]) {
    if (privateKey.test(key)) return null;
  }
  return url;
}

const name = text => nonblank(text) ? text.normalize('NFKC').toLowerCase().replace(/\s+/g, '') : '';

// 只比较本机目录。命中指纹说明文件一致，不推断权属、授权范围或获得途径。
export function publicMatches(asset, catalog = []) {
  const exact = [], hints = [];
  const title = name(asset?.title);
  const fp = fileFingerprint(asset?.fingerprint) && asset.fingerprint;
  if (!Array.isArray(catalog) || (!fp && !title)) return [];
  for (const item of catalog) {
    if (!nonblank(item?.title)) continue;
    const same = fp && (item.fingerprint === fp || (Array.isArray(item.fingerprints) && item.fingerprints.includes(fp)));
    if (!same) {
      const aliases = Array.isArray(item.aliases) ? item.aliases : [];
      if (!title || (name(item.title) !== title && !aliases.some(alias => name(alias) === title))) continue;
    }
    const url = catalogUrl(item.url);
    if (!url) continue;
    const license = nonblank(item.license) ? item.license : '许可信息待核实';
    (same ? exact : hints).push({ title: item.title, url: url.href, license, exact: Boolean(same) });
  }
  return exact.length ? exact : hints;
}

export function sourceReport(state, asset, catalog) {
  const seller = asset.seller ?? state.did;
  return {
    matches: publicMatches(asset, catalog).slice(0, 5), size: catalog?.length,
    listings: state.listings.filter(l => l.seller !== seller && l.fingerprint === asset.fingerprint).length,
    declarations: (state.statements ?? []).filter(x => x.fingerprint === asset.fingerprint).length,
    evidence: asset.evidence,
  };
}
