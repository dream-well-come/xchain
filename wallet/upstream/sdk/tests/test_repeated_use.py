"""Repeated use of a reserved lock. Unsigned functional fixtures only."""
from unittest import TestCase
from test_index_plus import a, b, c, d, money, register, change, add, Coin, vm
from xchain.protocol import ProtocolIndex


class RepeatedUse(TestCase):
    def setUp(self):
        self.ix = ProtocolIndex(accounts=(a, b, c, d), complete=True)
        fa, fb = money(1, a), money(2, b)
        ra, rb = register(a, fa), register(b, fb)
        self.owner, self.later = ra.txid, rb.txid
        request = change(ra.txid, ra, fa, Coin.at(fa, 2), a, c, vm.START, 3)
        self.first = change(rb.txid, rb, fb, Coin.at(fb, 2), b, c)
        finish = change(ra.txid, request, request, Coin.at(fa, 3), a, c, vm.FINISH, 3)
        self.away = change(rb.txid, self.first, self.first, Coin.at(fb, 3), c, b)
        self.again = change(rb.txid, self.away, self.away, Coin.at(fb, 4), b, c)
        self.fresh = change(rb.txid, self.again, self.again, Coin.at(fb, 5), c, d)
        add(self.ix, fa, fb)
        add(self.ix, ra, rb)
        add(self.ix, request, self.first)
        while self.ix.tip[0] < 722:
            add(self.ix)
        add(self.ix, finish)

    def check_repeat(self):
        state = self.ix.identity_status(self.owner)
        self.assertEqual((state["status"], state["reason"]), ("conflict", "occupied"))
        self.assertEqual([e["txid"] for e in state["conflicts"]], [self.first.txid, self.again.txid])
        self.assertEqual(self.ix.lock_status(c)["first"], self.owner)
        self.assertEqual(self.ix.lock_status(c)["later"], [self.later])
        self.assertFalse(state["automatic"])
        for who in (self.owner, self.later):
            for auto in (False, True):
                for identify in (False, True):
                    self.assertEqual(self.ix.check_action(who, c, automatic=auto,
                                     identify=identify)["pause"], auto and identify)

    def test_rewind_retains_reservation_only_until_reentry(self):
        add(self.ix, self.away)
        add(self.ix, self.again)
        self.check_repeat()
        self.ix.rewind(724)
        status = self.ix.identity_status(self.owner)
        self.assertEqual((status["status"], status["warning"]), ("active", "shared-control"))
        self.assertEqual(len(status["conflicts"]), 1)
        add(self.ix, self.again, branch=2)
        self.check_repeat()
        add(self.ix, self.fresh, branch=2)
        for who in (self.owner, self.later):
            status = self.ix.identity_status(who)
            self.assertEqual((status["status"], status["conflicts"]), ("active", []))
        self.assertEqual([e["txid"] for e in self.ix.conflicts if e["target"] == c.identity_lock.hex()],
                         [self.first.txid, self.again.txid])

    def test_reentry_in_one_block(self):
        add(self.ix, self.away, self.again)
        self.check_repeat()
        self.assertEqual(self.ix.identity_status(self.owner)["conflicts"][-1]["position"], 1)
