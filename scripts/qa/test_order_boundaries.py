"""Local RC2 order boundaries. Use the bundled SDK and synthetic in-memory blocks.

From the package root:
    XCHAIN_OPENSSL_LIB="$PWD/.runtime/lib/libcrypto.3.dylib" \
      .runtime/python/bin/python -B scripts/qa/test_order_boundaries.py -v

H denotes the mined lock height. All offsets below refer to the *next* block,
the candidate for a pending transaction. No RPC, user wallet or live node.
"""
import os
from unittest.mock import patch
from pathlib import Path
import sys
import unittest
from dataclasses import replace

ROOT = Path(__file__).resolve().parents[2]
lib = ROOT / '.runtime/lib/libcrypto.3.dylib'
if lib.is_file():
    os.environ.setdefault('XCHAIN_OPENSSL_LIB', str(lib))
sys.path.insert(0, str(ROOT / 'market/community/rc2'))

import test_market  # Reuse the two-party fixture without rerunning its tests.
from refund import prepare_refund
from xchain import p2pqh, sha256


class OrderBoundaries(unittest.TestCase):
    def setUp(self):
        self.f = f = test_market.MarketTests()
        self.addCleanup(f.doCleanups)
        f.setUp()

    def lock(self):
        f = self.f
        f.prepare()
        receipt = f.send(f.b, 'lock', **f.fields)
        self.assertEqual(receipt['status'], 'pending')
        f.node.mine()
        state = f.state()
        self.assertEqual(state['status'], 'locked')
        self.assertEqual(state['lockTxId'], receipt['txId'])
        self.h = state['lockHeight']
        self.assertEqual(self.h, f.node.rules()['next_height'] - 1)
        self.assertEqual([state[k] - self.h for k in ('firstClaim', 'lastClaim', 'firstRefund')],
                         [6, 36, 37])
        self.locked = f.c.tx(receipt['txId']).outputs[0]

    def advance_to(self, offset):
        node = self.f.node
        n = self.h + offset - node.rules()['next_height']
        self.assertGreaterEqual(n, 0)
        node.mine(n)
        self.assertEqual(node.rules()['next_height'], self.h + offset)

    def blocked(self, who, action, **fields):
        f = self.f
        before = f.node.sent, f.state()['status']
        with self.assertRaises(ValueError):
            f.send(who, action, **fields)
        self.assertEqual((f.node.sent, f.state()['status']), before)

    def claim_at(self, offset):
        f = self.f
        self.advance_to(offset)
        self.blocked(f.b, 'refund')
        before = f.node.sent
        f.worker.tick()
        f.worker.tick()
        self.assertEqual(f.node.sent, before + 1)
        pending = f.state()
        self.assertEqual(pending['status'], 'claimPending')
        self.assertTrue(pending['secretExposed'])
        self.blocked(f.b, 'open')
        self.blocked(f.b, 'accept', digest=f.fields['digest'])
        f.node.mine()
        f.worker.tick()
        self.assertEqual(f.node.sent, before + 1)
        t = f.state()
        self.assertEqual((t['height'], t['status'], t['settlement'], t['delivered']),
                         (self.h + offset, 'confirmed', 'claimed', False))
        self.assertEqual(t['txId'], pending['pendingTxId'])
        self.assertEqual(f.send(f.b, 'open')['secret'], f.secret.hex())
        self.blocked(f.b, 'refund')
        return f.c.tx(t['txId'])

    def test_next_H_plus_5_rejects_then_H_plus_6_claims_once(self):
        self.lock()
        f = self.f
        self.advance_to(5)
        before = f.node.sent
        f.worker.tick()
        self.assertEqual(f.node.sent, before)
        with self.assertRaisesRegex(ValueError, '领取窗口'):
            f.c.claim('claim/' + f.id, f.id, f.worker.signer, f.secret)
        self.assertFalse(f.state()['secretExposed'])
        self.assertEqual(f.node.sent, before)
        self.blocked(f.b, 'refund')
        self.claim_at(6)

    def test_next_H_plus_36_still_claims_no_refund_after_settlement(self):
        self.lock()
        self.claim_at(36)
        self.advance_to(50)
        self.blocked(self.f.b, 'refund')

    def test_next_H_plus_37_only_refunds_principal_once(self):
        f = self.f
        self.lock()
        self.advance_to(36)
        self.blocked(f.b, 'refund')
        self.advance_to(37)
        before = f.node.sent
        f.worker.tick()
        self.assertEqual(f.state()['status'], 'refundable')
        self.assertEqual(f.node.sent, before)
        with self.assertRaisesRegex(ValueError, '领取窗口'):
            f.c.claim('claim/' + f.id, f.id, f.worker.signer, f.secret)
        self.blocked(f.s, 'refund')
        result = f.send(f.b, 'refund')
        self.assertEqual(result['status'], 'refundPending')
        self.blocked(f.b, 'refund')
        f.node.mine()
        t = f.state()
        self.assertEqual((t['height'], t['status']), (self.h + 37, 'refunded'))
        refund = f.c.tx(result['txId'])
        self.assertEqual(refund.outputs[0].script, f.market.wallets[f.b].account.lock)
        self.assertEqual(refund.outputs[0].amount, 1_000_000)
        self.assertEqual(refund.fee([self.locked]), 50_000)
        self.blocked(f.b, 'refund')
        self.blocked(f.b, 'open')
        self.blocked(f.b, 'accept', digest=f.fields['digest'])
        self.assertEqual(f.node.sent, before + 1)

    def test_late_wallet_refund_requires_original_lock_and_does_not_broadcast(self):
        f = self.f
        self.lock()
        ticket = f.send(f.b, 'refundTicket')
        lock_id = f.state()['lockTxId']
        signer = f.market.wallets[f.b].signer
        before = f.node.sent
        self.advance_to(36)
        with self.assertRaisesRegex(ValueError, '尚未到期'):
            prepare_refund(f.c, ticket, signer, lock_id)
        self.advance_to(100)
        self.assertEqual(f.state()['status'], 'refundable')
        with self.assertRaisesRegex(ValueError, '钱包记录'):
            prepare_refund(f.c, ticket, signer, f.buy['listingId'])
        draft = prepare_refund(f.c, ticket, signer, lock_id)
        self.assertEqual(draft.inputs[0].txid, lock_id)
        self.assertEqual(draft.outputs[0].amount, 1_000_000)
        self.assertEqual(f.node.sent, before)
        self.assertEqual(f.state()['status'], 'refundable')

    def test_claim_dropped_at_deadline_refund_preserves_exposure_warning(self):
        f = self.f
        self.lock()
        self.advance_to(36)
        f.worker.tick()
        attempt = f.state()
        self.assertEqual(attempt['status'], 'claimPending')
        f.node.pool.clear()  # Candidate excluded from H+36.
        self.advance_to(37)
        f.worker.tick()
        self.assertEqual(f.state()['status'], 'refundable')
        f.send(f.b, 'refund')
        f.node.mine()
        refunded = f.state()
        self.assertEqual(refunded['status'], 'refunded')
        self.assertTrue(refunded['secretExposed'])
        self.assertEqual(refunded['claimHistory'][0]['txId'], attempt['pendingTxId'])
        self.assertFalse(refunded['delivered'])
        self.blocked(f.b, 'open')

    def test_commission_distribution_and_budget_exact_to_one_unit(self):
        f = self.f
        f.send(f.b, 'cancel')
        recipient = p2pqh(f.worker.signer.pubkey)
        f.market.policy = replace(f.market.policy, commission=3829, recipient=recipient)
        f.market.wallets[f.b].funding_fee = 31
        before = f.node.sent
        with self.assertRaisesRegex(ValueError, '含费'):
            f.market.submit(f.b, f.buy, {'maxTotal': '1100030'})
        f.id = f.market.submit(f.b, f.buy, {'maxTotal': '1100031'})['orderId']
        self.assertEqual(f.node.sent, before)
        self.lock()
        self.assertEqual(self.locked.amount, 1_050_000)
        self.assertEqual(f.c.funding(f.id).prevout.amount, 1_100_000)
        tx = self.claim_at(6)
        payments = {o.script: o.amount for o in tx.outputs if o.amount}
        self.assertEqual(payments, {f.market.wallets[f.s].account.lock: 996_171, recipient: 3829})
        self.assertEqual(tx.fee([self.locked]), 50_000)

    def test_changed_commission_stops_lock_before_funding(self):
        f = self.f
        f.prepare()
        f.market.policy = replace(f.market.policy, commission=3829,
                                  recipient=p2pqh(f.worker.signer.pubkey))
        self.blocked(f.b, 'lock', **f.fields)
        self.assertIsNone(f.c.status(f.id))
        self.assertIsNone(f.c.db.execute('SELECT 1 FROM order_funding WHERE id=?', (f.id,)).fetchone())

    def test_pending_and_locked_retries_do_not_pay_twice(self):
        f = self.f
        f.prepare()
        f.send(f.b, 'lock', **f.fields)
        before = f.node.sent
        for expected in ['pending', 'locked']:
            self.assertEqual(f.state()['status'], expected)
            for who in (f.b, f.s):
                self.blocked(who, 'lock', **f.fields)
                self.blocked(who, 'cancel')
            with self.assertRaisesRegex(ValueError, '订单'):
                f.market.submit(f.b, f.buy, {'demandId': 'offchain'})
            self.assertEqual(f.node.sent, before)
            f.node.mine()

    def test_role_and_state_gates_for_receipt_and_issue(self):
        f = self.f
        self.lock()
        self.claim_at(6)
        before = f.node.sent
        for action in ('open', 'reportIssue', 'accept'):
            self.blocked(f.s, action, digest=f.fields['digest'])
        self.blocked(f.b, 'accept', digest='ff'*32)
        self.assertFalse(f.state()['delivered'])
        for _ in range(2):
            self.assertTrue(f.send(f.b, 'reportIssue')['issueReported'])
        self.assertEqual(f.state()['settlement'], 'claimed')
        self.blocked(f.b, 'refund')
        for _ in range(2):
            self.assertTrue(f.send(f.b, 'accept', digest=f.fields['digest'])['delivered'])
        self.blocked(f.b, 'reportIssue')
        self.assertTrue(f.state()['delivered'])
        self.assertEqual(f.node.sent, before)

    def test_lock_broadcast_succeeded_but_ack_timed_out_no_second_payment(self):
        f = self.f
        f.prepare()
        before = f.node.sent
        submit = f.node.broadcast

        def lost_ack(tx):
            txid = submit(tx)
            if tx.expiry:  # Simulate a lost lock reply, not a lost funding reply.
                raise TimeoutError
            return txid

        with patch.object(f.node, 'broadcast', side_effect=lost_ack):
            with self.assertRaises(TimeoutError):
                f.send(f.b, 'lock', **f.fields)
        pending = f.state()
        self.assertEqual(pending['status'], 'pending')
        self.assertIn(pending['lockTxId'], f.node.pool)
        self.blocked(f.b, 'lock', **f.fields)
        f.node.mine()
        self.assertEqual(f.state()['status'], 'locked')
        self.assertEqual(f.state()['lockTxId'], pending['lockTxId'])
        self.assertEqual(f.node.sent, before + 2)  # One funding, one lock.

    def test_two_orders_same_block_first_refund_and_second_claim_are_isolated(self):
        f = self.f
        self.lock()
        old_id, old_height = f.id, self.h
        listing = f.listing()
        publication = f.market.submit(f.s, listing, {})
        self.assertEqual(publication['status'], 'saved')
        buy = dict(f.buy, listingId=publication['listingId'], fingerprint=listing['fingerprint'],
                   amount=listing['price'])
        f.id = f.market.submit(f.b, buy, {})['orderId']
        f.secret = b'B' * 32
        f.fields.update(secretHash=sha256(f.secret).hex(), digest='12'*32)
        self.advance_to(30)  # Funding mines a block before the second lock.
        self.lock()
        self.assertEqual(self.h, old_height + 31)
        self.advance_to(6)
        before = f.node.sent
        f.worker.tick()
        rows = {t['id']: t for t in f.market.snapshot(f.b)['trades']}
        self.assertEqual(rows[old_id]['status'], 'refundable')
        self.assertEqual(rows[f.id]['status'], 'claimPending')
        f.market.transfer(f.b, dict(actor=f.b, action='refund', tradeId=old_id))
        f.node.mine()
        rows = {t['id']: t for t in f.market.snapshot(f.b)['trades']}
        self.assertEqual(f.node.sent, before + 2)
        for oid, result, payee, amount in [(old_id, 'refunded', f.b, 1_000_000),
                                           (f.id, 'claimed', f.s, 2_000_000)]:
            t = rows[oid]
            tx = f.c.tx(t['txId'])
            self.assertEqual((t['height'], t['settlement']), (old_height + 37, result))
            self.assertEqual(tx.inputs[0].txid, t['lockTxId'])
            self.assertEqual(tx.outputs[0].script, f.market.wallets[payee].account.lock)
            self.assertEqual(tx.outputs[0].amount, amount)
        self.assertIsNone(f.c.secret(rows[old_id]['lockTxId']))
        self.assertEqual(f.send(f.b, 'open')['secret'], f.secret.hex())

    def test_rc2_per_use_rejected_by_market_before_publication_or_payment(self):
        f = self.f
        f.send(f.b, 'cancel')
        before = f.node.sent
        with self.assertRaisesRegex(ValueError, '整包'):
            f.market.submit(f.s, f.listing(mode='perUse'), {})
        with self.assertRaisesRegex(ValueError, '订单与挂单'):
            f.market.submit(f.b, dict(f.buy, mode='perUse'), {})
        self.assertEqual(f.node.sent, before)
        self.assertEqual([t['status'] for t in f.market.snapshot(f.b)['trades']], ['failed'])


if __name__ == '__main__':
    unittest.main()
