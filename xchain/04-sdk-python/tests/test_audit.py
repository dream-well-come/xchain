"""Functional regression for read-only RC2 payment checks using public descriptors."""
from dataclasses import replace
import unittest

from xchain import CScript, TxInput, TxOutput, Transaction, p2pqh
from xchain.protocol import Coin, Account, Payment, split
from xchain.protocol.audit import (payment_quote, fee_for_bytes, dust_threshold, permissions,
                                   payment_status, migration_check)
from xchain.protocol import _account as vm
from xchain.protocol.records import Record, ACCOUNT
from xchain.script import hash256


def key(n):
    return bytes([n]) * 32


def lock(n):
    return p2pqh(b'\x01' + bytes([n]) * 1312)


def coin(i, value, dest):
    return Coin(key(i).hex(), 0, TxOutput(value, dest))


class Read:
    def __init__(self, src):
        self.src = src
        self.payments = {}
        self.pool = []
        self.tip = key(44).hex()
        self.height = 103
        self.complete = True

    def rules(self):
        return dict(tip=self.tip, next_height=self.height + 1, network='xctest2')

    def output_evidence(self, txid, vout):
        found = txid == self.src.txid
        return dict(txid=txid, vout=vout, block_hash=self.tip, height=self.height,
                    status='unspent' if found else 'unknown', complete=self.complete,
                    network='xctest2', source_height=92 if found else None,
                    missing=[] if found else ['source-transaction'])

    def call(self, name):
        return self.pool if name == 'getrawmempool' else self.tip

    def get_output(self, txid, vout, *, include_mempool=True):
        return self.src.prevout


class AuditTests(unittest.TestCase):
    def setUp(self):
        self.old = Account((key(1), key(2), key(3)))
        self.new = Account((key(4), key(5), key(6)))
        self.p = Payment(103, key(7), key(8), self.old.lock, key(9),
                         split([(lock(10), 900000), (lock(11), 100000)]), 50000)
        self.source = coin(12, 1100000, lock(12))
        self.tx = Transaction((self.source.input(),),
                              (self.p.output, TxOutput(0, self.p.record.script)), 102, 103)
        self.c = Read(self.source)

    def quote(self, **kw):
        return payment_quote(kw.pop('payment', self.p), kw.pop('source', self.source),
                             kw.pop('fee', 50000), relay_per_kb=1000, dust_per_kb=1000, **kw)

    def test_policy(self):
        self.assertEqual(fee_for_bytes(4345, 1212), 5266)
        self.assertEqual(fee_for_bytes(1, 1), 1)
        self.assertEqual(fee_for_bytes(1234, 0), 0)
        self.assertEqual(dust_threshold(self.p.output, 1000), 3827)
        self.assertEqual(dust_threshold(self.source.prevout, 1000), 3829)
        self.assertEqual(dust_threshold(self.tx.outputs[1], 1000), 0)
        for bad in (True, -1, 1.5):
            with self.assertRaises(ValueError):
                fee_for_bytes(bad, 1)

    def test_budget_and_required_exact_source(self):
        quote = self.quote(budget=1100000)
        self.assertEqual(quote['issues'], [])
        self.assertEqual(quote['net_cost_if_refunded'], 100000)
        over = self.quote(budget=1100000, extra_fees=[12000])
        self.assertEqual(over['issues'], ['over-budget'])
        self.assertEqual(over['total'], 1112000)
        for delta, issue in [(-1, 'insufficient-funds'), (1, 'exact-input-required')]:
            self.assertEqual(self.quote(source=coin(12, 1100000 + delta, lock(12)))['issues'], [issue])
        with self.assertRaises(ValueError):
            self.quote(account=self.old)
        with self.assertRaises(ValueError):
            self.quote(budget=True)

    def test_dust_and_fee_underpayment(self):
        p = replace(self.p, payments=split([(lock(10), 999999), (lock(11), 1)]))
        self.assertEqual(self.quote(payment=p)['dust'], [dict(path='claim', vout=1, value=1, minimum=3829)])
        self.assertIn('lock-fee-below-relay', self.quote(fee=1)['issues'])
        low = self.quote(payment=replace(self.p, fee=1))
        for path in ['claim', 'refund']:
            self.assertIn(path + '-fee-below-relay', low['issues'])

    def test_permissions(self):
        self.assertIsNone(permissions(self.p)['spend_key_hash'])
        checked = permissions(self.p, self.old)
        self.assertEqual(checked['spend_key_hash'], self.old.keys[0].hex())
        self.assertNotEqual(checked['spend_key_hash'], checked['refund_key_hash'])
        self.assertEqual(checked['spend_access'], 'unverified')
        self.assertEqual(permissions(replace(self.p, refund_lock=lock(15)))['spend_key_hash'],
                         lock(15)[3:35].hex())
        with self.assertRaises(ValueError):
            permissions(self.p, self.new)
        with self.assertRaises(ValueError):
            replace(self.p, refund_key=self.p.claimant)

    def test_incomplete_quote_or_pool(self):
        self.assertIsNone(self.quote(fee=None)['total'])
        self.assertEqual(self.quote(fee=None)['missing'], ['lock_fee'])
        self.c.pool = None
        result = payment_status(self.c, self.c, self.p, self.tx, self.source, delivery_clear=True)
        self.assertEqual(result['missing'], ['mempool'])
        self.assertEqual(result['choices'], [])
        self.assertFalse(result['auto_pay'])
        self.assertIsNone(result['refunded'])

    def test_timeouts_are_not_retries(self):
        def status(clear=None):
            return payment_status(self.c, self.c, self.p, self.tx, self.source, delivery_clear=clear)
        self.assertEqual(status()['state'], 'review-delivery')
        self.assertFalse(status('yes')['payer_may_choose'])
        self.assertTrue(status(True)['payer_may_choose'])
        self.c.height -= 1
        self.assertEqual(status(True)['state'], 'not-yet-confirmed')
        self.c.pool.append(self.tx.txid)
        self.assertEqual(status(True)['state'], 'pending')
        self.c.complete = False
        self.assertEqual(status(True)['state'], 'unknown')
        self.c.complete = True
        self.c.rules = lambda: (_ for _ in ()).throw(TimeoutError())
        self.assertEqual(status(True)['state'], 'unknown')
        self.assertFalse(status(True)['payer_may_choose'])

    def test_conflict_or_unstable_view(self):
        self.c.get_output = lambda *a, **kw: None if not kw else self.source.prevout
        def status():
            return payment_status(self.c, self.c, self.p, self.tx, self.source, delivery_clear=True)
        self.assertEqual(status()['state'], 'input-in-use')
        self.c.get_output = lambda *a, **kw: self.source.prevout
        self.c.call = lambda name: [] if name == 'getrawmempool' else key(55).hex()
        self.assertEqual(status()['state'], 'unknown')
        self.assertFalse(status()['payer_may_choose'])

    def test_migration_reconciliation(self):
        did = key(10).hex()
        cred = coin(10, 100000, self.old.identity_lock)
        chosen = coin(11, 200000, self.old.lock)
        fee = coin(12, 50000, lock(12))
        remain = coin(13, 400000, self.old.lock)
        note = Record(ACCOUNT, bytes.fromhex(did) + bytes([vm.ROTATE]) + hash256(self.new.credential))
        tx = Transaction((cred.input(), chosen.input(), fee.input()),
                         (TxOutput(100000, self.new.identity_lock), TxOutput(200000, self.new.lock),
                          TxOutput(0, note.script)))
        def check(t):
            return migration_check(self.old, self.new, did, cred, chosen, fee, [chosen, remain], t)
        self.assertEqual(check(tx)['remaining_amount'], 400000)
        self.assertEqual(check(tx)['fee'], 50000)
        with self.assertRaises(ValueError):
            check(replace(tx, inputs=(cred.input(), remain.input(), fee.input())))
        with self.assertRaises(ValueError):
            check(replace(tx, outputs=(TxOutput(99999, self.new.identity_lock),) + tx.outputs[1:]))


if __name__ == '__main__':
    unittest.main()
