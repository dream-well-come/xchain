import test from 'node:test';
import assert from 'node:assert/strict';
import { deliveryEvidence } from '../src/delivery-evidence.js';
import { dialog } from '../src/dialogs.js';

const item = { id: 'L', seller: 's', price: '1000000', license: 'use', mode: 'bundle',
  delivery: 'key', fingerprint: 'dataset-v1:' + 'a'.repeat(64) };
const verifiedDigest = 'f'.repeat(64);

test('锁款前公开样本按可用性展示，快照及云盘地址均不能证明本机已验包', () => {
  const listing = { ...item, sample: { rate: 2 }, cloudStatus: 'sent', prepared: true,
    delivered: true, verifiedDigest };
  const preview = deliveryEvidence(listing);
  assert.match(preview, /锁款前.*接收后可核对.*公开样本/);
  assert.match(preview, /领取结清后.*原件.*比对挂单指纹.*不能证明数据质量/);
  assert.doesNotMatch(preview, /已核对|待核验|<code>/);
  assert.doesNotMatch(deliveryEvidence(item), /公开样本/);
  assert.doesNotMatch(deliveryEvidence({ ...listing, active: false }), /公开样本/);
  assert.doesNotMatch(deliveryEvidence(listing, { verifiedDigest: '<script>' }), /已核对|<script>/);
});

test('锁款确认只显示密文摘要和预期指纹，按交付类型说明结清后的核验边界', () => {
  for (const [delivery, prefix, label, limit] of [
    ['key', 'dataset-v1', '原件', /数据质量或权属/],
    ['link', 'link-v1', '链接地址', /远端内容、权限和有效期/],
    ['result', 'sha256', '结果文件', /分析是否准确需另行判断/],
  ]) {
    const fingerprint = prefix + ':' + 'c'.repeat(64);
    const view = deliveryEvidence({ ...item, delivery, fingerprint, secret: '不应暴露' },
      { verifiedDigest, factorHash: '不应暴露' });
    assert.match(view, /锁款前 · 已核对密文.*专属钥匙包.*卖家签名.*秘密保管凭证/);
    assert.match(view, /领取结清后 · 待核验/);
    assert.match(view, limit);
    assert.ok(view.includes(verifiedDigest) && view.includes(label + '预期指纹') && view.includes(fingerprint));
    assert.doesNotMatch(view, /不应暴露|已核验签收/);
  }
});

test('演示直传按锁款后交钥匙说明，不误报链上领取或已验包', () => {
  const view = deliveryEvidence(item, { chain: false, verifiedDigest });
  assert.match(view, /接收时自动核对密文摘要/);
  assert.match(view, /锁款取得钥匙后/);
  assert.doesNotMatch(view, /已核对|专属钥匙包|领取结清|<code>/);
});

test('交易详情仅对进行中或有效结清订单展示说明，未知状态和撤块不暗示已核验', () => {
  const trade = { ...item, id: 'T', buyer: 'b', listingId: 'L', amount: item.price,
    network: 'xctest2', status: 'ordered' };
  const state = { did: 'b', identities: [], canTransfer: true, chain: { height: 120 },
    listings: [item], trades: [trade], statements: [], reviews: [] };
  const detail = () => dialog(state, 'trade', trade.id);
  for (const status of ['ordered', 'expired', 'pending', 'locked', 'claimPending']) {
    trade.status = status;
    assert.match(detail(), /data-evidence/);
    assert.doesNotMatch(detail(), /已核对密文|已核验签收/);
  }
  for (const status of ['detached', 'confirmed', 'refundable', 'refunded', 'failed', 'unknown']) {
    trade.status = status;
    assert.doesNotMatch(detail(), /data-evidence|已核对密文|已核验签收/);
  }
});
