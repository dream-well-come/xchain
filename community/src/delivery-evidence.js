import { canSample } from './community.js';
import { esc } from './ui.js';

// 只有本机刚完成 verify 的锁款确认页可以传入密文摘要。
// 订单快照、卖方已发送或链上已领取都不能证明这台设备已核验交付物。
export function deliveryEvidence(item, { chain = true, verifiedDigest } = {}) {
  const { delivery, fingerprint } = item;
  const target = {
    key: ['原件', '解密原件并比对挂单指纹。指纹一致不能证明数据质量或权属。'],
    link: ['链接地址', '解密并比对链接地址指纹。请自行核实远端内容、权限和有效期，再签收。'],
    result: ['结果文件', '只解密并比对结果文件指纹。买家拿不到原件，分析是否准确需另行判断。'],
  };
  if (!Object.hasOwn(target, delivery)) return '';
  const [name, after] = target[delivery];
  const checked = chain && /^[a-f0-9]{64}$/.test(verifiedDigest);
  const sample = item.sample && item.active !== false && canSample(fingerprint, delivery)
    ? '可另看原件公开样本。' : '';
  const before = chain
    ? (checked ? '已核对' : '接收后可核对') + '密文摘要、专属钥匙包、卖家签名和秘密保管凭证。'
    : '接收时自动核对密文摘要，通过后请求锁款。';
  return `<section class="fields" aria-label="交付核验范围" data-evidence>
    <div class="note"><strong>锁款前${checked ? ' · 已核对密文' : ''}</strong><p>${before}${sample}</p></div>
    <div class="note"><strong>${chain ? '领取结清后' : '锁款取得钥匙后'}${checked ? ' · 待核验' : ''}</strong><p>${after}</p></div>
  </section>${checked ? `<details class="note"><summary>查看密文摘要和待核验指纹</summary>
    <p>密文 SHA-256<br><code>${esc(verifiedDigest)}</code></p>
    <p>${name}预期指纹<br><code>${esc(fingerprint)}</code></p></details>` : ''}`;
}
