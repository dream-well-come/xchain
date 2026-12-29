"""Unpaid deadlines on a private database, synthetic chain and real RC2 signatures."""
import io
import json
import sqlite3
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import test_extension_funds
import test_market
import test_team_funds
from custody import seal
from gateway import gateway
from market import Market
from terms import MarketError

DAY = 86400
START = 1_790_000_000


class UnpaidOrderTests(unittest.TestCase):
    def setUp(self):
        self.time = self.enterContext(patch('market.time')).time
        self.time.return_value = START
        case = self.c = test_market.MarketTests()
        self.addCleanup(case.doCleanups)
        case.setUp()
        self.db = case.c.db

    def deadline(self):
        return tuple(self.db.execute('SELECT due,released FROM order_deadlines WHERE id=?',
                                     (self.c.id,)).fetchone())

    def reopen(self):
        c = self.c
        c.market = Market(c.c, c.market.wallets, c.worker.signer.pubkey, c.worker.hold)

    def test_order_boundary_release_once_and_reorder_same_listing_and_demand(self):
        c = self.c
        due = START + DAY
        self.assertEqual(self.deadline(), (due, None))
        self.time.return_value = due - 0.001
        for who in (c.b,c.s):
            trade = c.market.snapshot(who)['trades'][0]
            self.assertEqual((trade['status'], trade['unpaidUntil']), ('ordered',due*1000))
        with self.assertRaises(MarketError):
            c.market.submit(c.b,c.buy,dict(demandId='offchain'))
        self.time.return_value = due
        self.assertEqual(c.market.expire_unpaid(), 1)
        self.assertEqual(c.market.expire_unpaid(), 0)
        self.assertEqual(self.deadline(), (due,due))
        self.time.return_value = START
        self.reopen()
        closed = c.state()
        self.assertEqual((closed['status'],closed['releasedAt']), ('failed',due*1000))
        self.assertNotIn('unpaidUntil',closed)
        for actor,action in ((c.s,'custodyKey'),(c.s,'seal'),(c.b,'lock'),(c.b,'verify'),(c.b,'cancel')):
            with self.subTest(action=action), self.assertRaisesRegex(MarketError,'超时'):
                c.send(actor,action,**c.fields)
        fresh = c.market.submit(c.b,c.buy,dict(demandId='offchain'))
        self.assertNotEqual(c.id,fresh['orderId'])
        self.assertEqual(c.state()['status'],'ordered')

    def test_first_seal_only_renews_and_no_payment_after_delivery(self):
        c = self.c
        self.time.return_value += DAY - 1
        key = c.send(c.s,'custodyKey')['custodyKey']
        self.assertEqual(self.deadline(),(START+DAY,None))
        packet = seal(key,c.id,c.fields,c.secret)
        c.send(c.s,'seal',envelope=packet,**c.fields)
        due = START + 2*DAY - 1
        self.assertEqual(self.deadline(),(due,None))
        signed = self.db.execute('SELECT body,signature FROM orders WHERE id=?',(c.id,)).fetchone()
        self.time.return_value = due - 1
        c.send(c.s,'seal',envelope=packet,**c.fields)
        c.send(c.b,'verify',**c.fields)
        with self.assertRaises(MarketError):
            c.send(c.s,'seal',envelope=packet,**dict(c.fields,digest='ad'*32))
        self.assertEqual(self.deadline(),(due,None))
        self.time.return_value = due
        sent = c.node.sent
        with self.assertRaisesRegex(MarketError,'超时'):
            c.send(c.b,'lock',**c.fields)
        self.assertEqual(c.node.sent,sent)
        self.assertEqual(signed,self.db.execute('SELECT body,signature FROM orders WHERE id=?',(c.id,)).fetchone())
        self.assertEqual(c.state()['status'],'failed')

    def test_manual_cancel_stays_manual_for_both_roles(self):
        c = self.c
        for who in (c.s,c.b):
            c.send(who,'cancel')
            self.time.return_value += 2*DAY
            self.assertEqual(c.market.expire_unpaid(),0)
            self.assertNotIn('releasedAt',c.state())
            self.assertIsNone(self.deadline()[1])
            c.id = c.market.submit(c.b,c.buy,{})['orderId']

    def test_legacy_grace_is_once_signature_unchanged(self):
        c = self.c
        c.prepare()
        signed = self.db.execute('SELECT body,signature,proof FROM orders').fetchone()
        with self.db:
            self.db.execute('DROP TABLE order_deadlines')
        self.time.return_value += 10*DAY
        self.reopen()
        due = self.time.return_value + DAY
        self.time.return_value += DAY - 1
        self.reopen()
        self.assertEqual(self.deadline(), (due,None))
        self.assertEqual(c.state()['status'],'ordered')
        self.time.return_value += 1
        self.assertEqual(c.state()['status'],'failed')
        self.assertEqual(signed,self.db.execute('SELECT body,signature,proof FROM orders').fetchone())

    def test_gateway_with_closed_tabs_and_rpc_unavailable(self):
        c = self.c
        self.time.return_value += DAY
        root = Path(self.enterContext(TemporaryDirectory()))
        command = dict(op='expireUnpaid')
        lines = [dict(command,did=c.b), dict(command,now=0), command, command]
        raw = io.StringIO(''.join(json.dumps(m)+'\n' for m in lines))
        out = io.StringIO()
        with patch('sys.stdin',raw), redirect_stdout(out), redirect_stderr(io.StringIO()), \
                patch.object(c.c,'sync',side_effect=AssertionError('RPC not needed')):
            gateway(c.market,root/'chain.db',None)
        ready, actor, clock, one, again = map(json.loads,out.getvalue().splitlines())
        self.assertEqual(ready,dict(ready=True))
        self.assertTrue('error' in actor and 'error' in clock)
        self.assertEqual([one,again],[dict(result=1),dict(result=0)])
        self.assertEqual(c.state()['status'],'failed')

    def test_atomic_rollback_then_retry(self):
        c = self.c
        self.time.return_value += DAY
        self.db.execute("""CREATE TEMP TRIGGER fail_release BEFORE UPDATE OF cancelled ON orders
                        BEGIN SELECT raise(ABORT, 'simulated IO'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            c.market.expire_unpaid()
        self.assertIsNone(self.deadline()[1])
        self.assertEqual(self.db.execute('SELECT cancelled FROM orders').fetchone()[0],0)
        self.db.execute('DROP TRIGGER fail_release')
        self.assertEqual(c.market.expire_unpaid(),1)

    def test_pending_locked_claimed_and_reorg_remain_reconcilable(self):
        c = self.c
        c.prepare()
        c.send(c.b,'lock',**c.fields)
        self.time.return_value += 20*DAY
        self.assertEqual(c.state()['status'],'pending')
        c.node.mine(6)
        self.assertEqual(c.state()['status'],'locked')
        c.worker.tick()
        self.assertEqual(c.state()['status'],'claimPending')
        c.node.mine()
        self.assertEqual(c.state()['status'],'confirmed')
        c.node.blocks.popitem()
        self.assertEqual(c.state()['status'],'detached')
        self.assertIsNone(self.deadline()[1])

    def test_refundable_and_refunded_do_not_expire(self):
        c = self.c
        c.prepare()
        c.send(c.b,'lock',**c.fields)
        c.node.mine(37)
        self.time.return_value += 20*DAY
        self.assertEqual(c.state()['status'],'refundable')
        c.send(c.b,'refund')
        self.assertEqual(c.state()['status'],'refundPending')
        c.node.mine()
        self.assertEqual(c.state()['status'],'refunded')
        self.assertIsNone(self.deadline()[1])

    def test_lock_ack_lost_then_missed_height_allows_relock(self):
        c = self.c
        c.prepare()
        broadcast = c.node.broadcast
        def drop(tx):
            if tx.expiry:
                raise TimeoutError
            return broadcast(tx)
        with patch.object(c.node,'broadcast',drop), self.assertRaises(TimeoutError):
            c.send(c.b,'lock',**c.fields)
        self.time.return_value += DAY
        self.assertEqual(c.state()['status'],'unknown')
        c.node.mine()
        self.assertEqual(c.state()['status'],'expired')
        self.assertEqual(c.send(c.b,'lock',**c.fields)['status'],'pending')
        self.assertIsNone(self.deadline()[1])

    def test_mixed_batch_preserves_partial_financial_records(self):
        # Synthetic interrupted migration. Each surviving reference protects the
        # affected order even when the ledger cannot yet prove current status.
        c = self.c
        due = START+DAY
        refs = ('','anchor/','claim/','refund/')
        with self.db:
            for n in range(128):
                key = f'{n:032x}'
                self.db.execute('INSERT INTO orders(id,body) SELECT ?,body FROM orders WHERE id=?',(key,c.id))
                self.db.execute('INSERT INTO order_deadlines VALUES(?,?,NULL)',(key,due))
                if n < len(refs):
                    self.db.execute('INSERT INTO rc_sent(ref,id) VALUES(?,?)',(refs[n]+key,f'{n:064x}'))
                elif n == 4:
                    self.db.execute('INSERT INTO order_funding VALUES(?,?,0)',(key,'11'*32))
                elif n == 5:
                    self.db.execute("INSERT INTO rc_old_locks VALUES(?,?,'pending')",('22'*32,key))
                elif n == 6:
                    self.db.execute('UPDATE orders SET issue=1 WHERE id=?',(key,))
                elif n == 7:
                    self.db.execute('UPDATE orders SET opened=1 WHERE id=?',(key,))
        self.time.return_value = due
        self.assertEqual(c.market.expire_unpaid(),121)
        self.assertEqual(c.market.expire_unpaid(),0)
        remaining = {x[0] for x in self.db.execute('SELECT id FROM orders WHERE cancelled=0')}
        self.assertEqual(remaining,{f'{n:032x}' for n in range(8)})


class FundingHistoryTests(unittest.TestCase):
    def test_missing_legacy_binding_does_not_release_or_cancel_retry(self):
        old = test_team_funds.LocalOrderRecoveryTests()
        self.addCleanup(old.doCleanups)
        old.setUp()
        tid,_ = old.lost(legacy=True)
        c = old.case
        with patch('market.time.time',return_value=4_000_000_000):
            self.assertEqual(c.market.expire_unpaid(),0)
            self.assertEqual(old.f.retry(tid),dict(txId=tid,status='pending'))
            self.assertTrue(c.state()['fundingPending'])
            self.assertNotIn('unpaidUntil',c.state())

    def test_only_quote_can_expire_and_late_signed_response_is_refused(self):
        ext = test_extension_funds.ExtensionTests()
        self.addCleanup(ext.doCleanups)
        ext.setUp()
        tx = ext.sign(ext.source())
        c = ext.c
        sent = c.node.sent
        with patch('market.time.time',return_value=4_000_000_000), self.assertRaisesRegex(MarketError,'超时'):
            ext.submit(tx)
        self.assertEqual(c.node.sent,sent)
        self.assertEqual(c.state()['status'],'failed')
        self.assertFalse(c.c.db.execute('SELECT 1 FROM order_funding').fetchone())

    def test_funding_pending_then_confirmed_no_deadline(self):
        ext = test_extension_funds.ExtensionTests()
        self.addCleanup(ext.doCleanups)
        ext.setUp()
        tx = ext.sign(ext.source())
        ext.submit(tx)
        c = ext.c
        with patch('market.time.time',return_value=4_000_000_000):
            for _ in range(2):
                self.assertEqual(c.market.expire_unpaid(),0)
                t = c.state()
                self.assertTrue(t['fundingPending'])
                self.assertNotIn('unpaidUntil',t)
                self.assertEqual(t['termsTxId'],tx.txid)
                c.node.mine()


if __name__ == '__main__':
    unittest.main()
