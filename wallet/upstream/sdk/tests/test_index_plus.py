"""Deterministic branch fixtures, not evidence that a node accepted these transactions."""
from dataclasses import replace
from unittest import TestCase

from xchain import Transaction, TxInput, TxOutput
from xchain import script as s
from xchain.protocol import Account, Coin, Grant, Payment, ProtocolIndex, Record, split
from xchain.protocol import _account as vm
from xchain.protocol.account import CREDENTIAL
from xchain.protocol.records import ACCOUNT


def ident(n):
    return f"{n:064x}"


def account(n):
    return Account(tuple(bytes([k])*32 for k in range(n, n+3)), 720)


a, b, c, d = (account(n) for n in (1, 4, 7, 10))


def wallet(acc):
    return s.CScript([s.OP_DUP, s.OP_SHA256, acc.keys[0], s.OP_EQUALVERIFY, s.OP_CHECKPQSIG])


def money(n, acc):
    return Transaction((TxInput(ident(n + 5000), 0),), (
        TxOutput(150000, wallet(acc)), TxOutput(500000, acc.lock),
        *(TxOutput(50000, wallet(acc)) for _ in range(8))))


def register(acc, tx):
    return Transaction((Coin.at(tx).input(),),
                       (TxOutput(CREDENTIAL, acc.identity_lock), TxOutput(0, acc.registration.script)))


def change(did, previous, balance, fee, owner, target, op=vm.ROTATE, start=0):
    dest = owner if op == vm.CANCEL else target
    credential, funds = dest.identity_lock, dest.lock
    expiry = locktime = 0
    if op == vm.START:
        credential = s.p2sh32(vm.waiting(owner.keys, target.keys, start, owner.delay))
        funds = s.p2sh32(vm.waiting_funds())
        expiry, locktime = start, start - 1
    if op == vm.CANCEL:
        expiry = start + owner.delay - 1
    record = Record(ACCOUNT, bytes.fromhex(did) + bytes([op]) + s.hash256(target.credential))
    return Transaction((Coin.at(previous).input(owner.delay if op == vm.FINISH else 0xfffffffe),
                        Coin.at(balance, 1).input(), fee.input()),
                       (TxOutput(CREDENTIAL, credential), TxOutput(balance.outputs[1].amount, funds),
                        TxOutput(0, record.script)), expiry=expiry, locktime=locktime)


def add(index, *txs, branch=0):
    h, previous = index.tip
    index.connect_block(h+1, ident(branch*10000+h+1), txs, previous or ident(0))


class IdentityCases(TestCase):
    def setUp(self):
        self.fa, self.fb = money(1, a), money(2, b)
        self.ra, self.rb = register(a, self.fa), register(b, self.fb)
        self.da, self.db = self.ra.txid, self.rb.txid
        self.idx = ProtocolIndex(accounts=[a, b, c, d], complete=True)
        add(self.idx, self.fa, self.fb)

    def test_first_use_and_fork(self):
        other = money(3, a)
        duplicate = register(a, other)
        add(self.idx, self.ra, other, duplicate, self.rb)
        self.assertEqual(list(self.idx.identities), [self.da, self.db])
        self.assertEqual(self.idx.conflicts[0]["txid"], duplicate.txid)
        self.assertEqual(self.idx.identity_status(self.da)["status"], "active")
        self.assertEqual(self.idx.identity_status(duplicate.txid)["status"], "conflict")
        self.idx.rewind(1, ident(1))
        add(self.idx, other, duplicate, self.ra, branch=1)
        self.assertEqual(list(self.idx.identities), [duplicate.txid])
        first = self.idx.lock_history[a.identity_lock.hex()]["first"]
        self.assertEqual((first["position"], first["block_hash"]), (1, ident(10002)))

    def test_equivalence_is_full_role_order_and_delay(self):
        add(self.idx, self.ra)
        for other in (replace(a, keys=tuple(reversed(a.keys))), replace(a, delay=721),
                      replace(a, keys=(a.keys[0], *b.keys[1:]))):
            self.assertEqual(self.idx.check_identity(None, other, "register")["status"], "ok")
        self.assertEqual(self.idx.check_identity(None, a, "register")["reason"], "occupied")

    def test_rotate_both_scope_pauses_and_resume(self):
        add(self.idx, self.ra, self.rb)
        self.assertEqual(self.idx.check_identity(self.da, b)["status"], "conflict")
        move = change(self.da, self.ra, self.fa, Coin.at(self.fa, 2), a, b)
        add(self.idx, move)
        for who in (self.da, self.db):
            info = self.idx.identity_status(who)
            self.assertEqual(info["status"], "conflict")
            self.assertFalse(info["automatic"])
        for did in (self.da, self.db):
            for auto in (False, True):
                for identifies in (False, True):
                    decision = self.idx.check_action(did, b, automatic=auto, identify=identifies)
                    self.assertEqual(decision["pause"], auto and identifies)
                    self.assertEqual(decision["first"], self.db)
                    self.assertEqual(decision["later"], [self.da])
        self.assertFalse(self.idx.check_action(self.da, a, automatic=True, identify=True)["pause"])
        self.assertEqual(self.idx.identity_status(self.da)["credential"], (move.txid, 0))
        self.assertFalse(self.idx.identity_history[self.da][-1]["accepted"])
        self.assertEqual(self.idx.output_evidence(self.da, 0)["spender"], move.txid)
        fix = change(self.da, move, move, Coin.at(self.fa, 3), b, c)
        add(self.idx, fix)
        for who in (self.da, self.db):
            self.assertEqual(self.idx.identity_status(who)["status"], "active")
            self.assertTrue(self.idx.identity_status(who)["automatic"])
        self.assertFalse(self.idx.check_action(self.db, b, automatic=True, identify=True)["pause"])
        self.assertEqual(self.idx.conflicts[-1]["first"], self.db)
        self.assertEqual(self.idx.conflicts[-1]["later"], self.da)
        self.assertEqual(self.idx.resolutions[-1]["conflict"], move.txid)
        self.assertEqual(self.idx.lock_history[b.identity_lock.hex()]["did"], self.db)
        self.assertIsNone(self.idx.lock_history[b.identity_lock.hex()]["retired"])
        self.idx.rewind(2, ident(2))
        self.assertFalse(self.idx.conflicts)
        self.assertTrue(self.idx.identity_status(self.da)["automatic"])
        self.assertIsNone(self.idx.lock_history[a.identity_lock.hex()]["retired"])

    def test_retired_self_other_register_rotate_recovery(self):
        add(self.idx, self.ra, self.rb)
        move = change(self.da, self.ra, self.fa, Coin.at(self.fa, 2), a, c)
        add(self.idx, move)
        check = self.idx.check_identity
        self.assertEqual(check(self.da, a)["reason"], "retired-self")
        self.assertEqual(check(self.db, a, "start")["reason"], "retired-other")
        self.assertEqual(check(None, a, "register")["reason"], "retired-other")
        extra = money(8, a)
        add(self.idx, extra, register(a, extra))
        self.assertEqual(len(self.idx.identities), 2)
        self.assertEqual(self.idx.conflicts[0]["reason"], "retired-other")
        for did, old, funds, payer, source, reason in (
                (self.da, move, move, self.fa, c, "retired-self"),
                (self.db, self.rb, self.fb, self.fb, b, "retired-other")):
            for op in (vm.ROTATE, vm.START):
                action = change(did, old, funds, Coin.at(payer, 4), source, a, op, 5)
                add(self.idx, action)
                self.assertEqual(self.idx.conflicts[-1]["reason"], reason)
                if op == vm.START:
                    while self.idx.tip[0] < 724:
                        add(self.idx)
                    self.assertEqual(check(did, a, "finish")["reason"], reason)
                    finish = change(did, action, action, Coin.at(payer, 5), source, a, vm.FINISH, 5)
                    add(self.idx, finish)
                self.assertEqual(self.idx.identity_status(did)["status"], "conflict")
                self.assertEqual(self.idx.lock_history[a.identity_lock.hex()]["retired"]["txid"], move.txid)
                self.idx.rewind(4)

    def test_first_application_blocks_registration_and_cancel_releases(self):
        add(self.idx, self.ra)
        start = change(self.da, self.ra, self.fa, Coin.at(self.fa, 2), a, b, vm.START, 3)
        add(self.idx, start)
        self.assertEqual(self.idx.check_identity(None, b, "register")["reason"], "reserved")
        self.assertEqual(self.idx.lock_status(b)["status"], "recovering")
        self.assertNotIn(b.identity_lock.hex(), self.idx.lock_history)
        add(self.idx, self.rb)
        self.assertNotIn(self.db, self.idx.identities)
        self.assertEqual(self.idx.identity_status(self.db)["status"], "conflict")
        self.assertEqual(self.idx.identity_status(self.da)["status"], "recovering")
        self.assertEqual(self.idx.check_identity(self.da, b, "cancel")["status"], "ok")
        self.assertEqual(self.idx.check_identity(self.da, b, "finish")["reason"], "wrong-height")
        cancel = change(self.da, start, start, Coin.at(self.fa, 3), a, b, vm.CANCEL, 3)
        add(self.idx, cancel)
        self.assertEqual(self.idx.identity_status(self.da)["status"], "active")
        self.assertEqual(self.idx.lock_status(b)["status"], "unused")
        self.assertEqual(self.idx.check_identity(None, b, "register")["status"], "ok")
        fresh = money(777, b)
        new = register(b, fresh)
        add(self.idx, fresh, new)
        self.assertNotIn(self.db, self.idx.identities)
        self.assertEqual(self.idx.lock_status(b)["first"], new.txid)
        self.idx.rewind(4)
        while self.idx.tip[0] < 722:
            add(self.idx)
        self.assertEqual(self.idx.check_identity(self.da, b, "finish")["status"], "ok")
        self.assertEqual(self.idx.check_identity(self.da, b, "cancel")["reason"], "wrong-height")
        finish = change(self.da, start, start, Coin.at(self.fa, 4), a, b, vm.FINISH, 3)
        add(self.idx, finish)
        self.assertEqual(self.idx.lock_status(b)["first"], self.da)
        self.assertEqual(self.idx.identity_status(self.da)["status"], "active")
        self.idx.rewind(2)
        self.assertEqual(self.idx.check_identity(None, b, "register")["status"], "ok")
        self.assertFalse(self.idx.conflicts)
        add(self.idx, self.rb, branch=1)
        self.assertEqual(self.idx.lock_status(b)["first"], self.db)

    def test_two_rotations_same_block_order(self):
        add(self.idx, self.ra, self.rb)
        ma = change(self.da, self.ra, self.fa, Coin.at(self.fa, 2), a, c)
        mb = change(self.db, self.rb, self.fb, Coin.at(self.fb, 2), b, c)
        for first, second, d1, d2 in ((ma, mb, self.da, self.db), (mb, ma, self.db, self.da)):
            add(self.idx, first, second)
            self.assertEqual(self.idx.lock_history[c.identity_lock.hex()]["did"], d1)
            self.assertEqual(self.idx.conflicts[-1]["did"], d2)
            self.assertEqual(self.idx.conflicts[-1]["position"], 1)
            self.idx.rewind(2)

    def test_late_material_and_replay(self):
        move = change(self.da, self.ra, self.fa, Coin.at(self.fa, 2), a, b)
        add(self.idx, self.ra)
        add(self.idx, move)
        late = ProtocolIndex(complete=True)
        add(late, self.fa, self.fb)
        add(late, self.ra)
        add(late, move)
        self.assertEqual(late.check_identity(None, b, "register")["status"], "pending")
        self.assertEqual(late.register_account(a), 1)
        pending = late.identity_status(self.da)
        self.assertEqual(pending["status"], "pending")
        self.assertIsNone(pending["credential"])
        self.assertEqual(late.output_evidence(self.da, 0)["status"], "spent")
        self.assertEqual(late.register_account(b), 1)
        self.assertEqual(late.register_account(b), 0)
        self.assertEqual(late.identity_history, self.idx.identity_history)
        self.assertEqual(late.lock_history, self.idx.lock_history)
        self.assertEqual(late.identity_status(self.da), self.idx.identity_status(self.da))
        self.assertFalse(late.missing)

    def test_missing_prevout_and_partial_history(self):
        for idx in (ProtocolIndex(accounts=(a,), complete=True), ProtocolIndex(accounts=(a,))):
            add(idx, self.ra)
            self.assertEqual(idx.check_identity(None, a, "register")["status"], "pending")
            self.assertIn("prevout:", idx.missing[self.da][0])
            self.assertFalse(idx.identity_status(self.da)["automatic"])
            self.assertIsNone(idx.output_evidence(self.fa.txid, 0)["source_hash"])
        partial = ProtocolIndex(accounts=(a,), complete=True)
        partial.connect(21, self.fa)
        partial.connect(22, self.ra)
        self.assertFalse(partial.identity_status(self.da)["automatic"])
        self.assertEqual(partial.output_evidence(self.da, 0)["status"], "unknown")
        self.assertEqual(partial.check_identity(self.da, b)["status"], "pending")

    def test_block_guards_and_spender_rollback(self):
        idx = self.idx
        for h, bh, prev, net, txs in ((2, 2, 9, "xctest2", ()), (3, 3, 1, "xctest2", ()),
                                      (2, 2, 1, "regtest", ()), (2, 1, 1, "xctest2", ()),
                                      (2, 2, 1, "xctest2", (self.ra, self.ra))):
            with self.assertRaises(ValueError):
                idx.connect_block(h, ident(bh), txs, ident(prev), network=net)
            self.assertEqual(idx.tip, (1, ident(1)))
            self.assertFalse(idx.identities)
        add(idx, self.ra)
        with self.assertRaises(ValueError):
            idx.rewind(1, ident(5))
        with self.assertRaises(ValueError):
            idx.connect(3, self.rb)
        with self.assertRaises(ValueError):
            idx.connect_block(2, ident(2), [self.ra], ident(1))
        evidence = idx.output_evidence(self.fa.txid, 0)
        self.assertEqual((evidence["source_hash"], evidence["spent_hash"]), (ident(1), ident(2)))
        idx.rewind(1, ident(1))
        self.assertEqual(idx.output_evidence(self.fa.txid, 0)["status"], "unspent")
        self.assertEqual(idx.output_evidence(self.da, 0)["status"], "unknown")
        idx.rewind(0, ident(0))
        with self.assertRaises(ValueError):
            idx.connect_block(1, ident(8), (), ident(7))
        with self.assertRaises(ValueError):
            ProtocolIndex(complete=True).connect_block(9, ident(9), (), ident(8))

    def test_same_block_late_funding(self):
        idx = ProtocolIndex(complete=True, accounts=(a,))
        add(idx, self.ra, self.fa)
        self.assertEqual(idx.identity_status(self.da)["status"], "active")
        self.assertEqual(idx.output_evidence(self.fa.txid, 0)["status"], "spent")
        self.assertNotIn((self.fa.txid, 0), idx._live)

    def test_late_grant_and_two_locks(self):
        grant = Grant(a.keys[0], b.keys[0], a.lock, 100000, 1, 720)
        auth = Transaction((Coin.at(self.fa, 1).input(),),
                           (TxOutput(450000, grant.lock), TxOutput(0, grant.record.script)))
        payment = Payment(2, a.keys[0], b.keys[0], c.lock, d.keys[0],
                          split([(a.lock, 50000)]), 50000)
        funding = Transaction((TxInput(ident(9998), 0),), (TxOutput(150000, wallet(a)),)*2)
        locks = [Transaction((Coin.at(funding, i).input(),), (payment.output, TxOutput(0, payment.record.script)),
                             locktime=1, expiry=2) for i in range(2)]
        # A different block plus margin can commit to the same script deadline.
        other = replace(payment, block=3, margin=35)
        self.assertEqual(payment.redeem, other.redeem)
        add(self.idx, auth, funding, *locks)
        self.assertEqual(len(self.idx.missing), 3)
        self.idx.register_grant(grant)
        self.idx.register_payment(payment)
        self.idx.register_payment(other)
        self.assertFalse(self.idx.missing)
        self.assertEqual(self.idx.authorizations[auth.txid].status, "active")
        self.assertEqual(self.idx.payments, {tx.txid: "locked" for tx in locks})
        while self.idx.tip[0] < payment.deadline:
            add(self.idx)
        refund = Transaction((Coin.at(locks[1]).input(),), (TxOutput(50000, c.lock),), locktime=38)
        add(self.idx, refund)
        self.assertEqual(self.idx.payments[locks[1].txid], "refunded")
        self.assertEqual(self.idx.payments[locks[0].txid], "locked")
        self.idx.rewind(2)
        self.assertEqual(self.idx.payments[locks[1].txid], "locked")

    def test_prior_owner_leaves_first_does_not_transfer_rights(self):
        add(self.idx, self.ra, self.rb)
        move = change(self.da, self.ra, self.fa, Coin.at(self.fa, 2), a, b)
        add(self.idx, move)
        other = change(self.db, self.rb, self.fb, Coin.at(self.fb, 2), b, c)
        add(self.idx, other)
        owner = self.idx.identity_status(self.db)
        occupant = self.idx.identity_status(self.da)
        self.assertEqual((owner["status"], owner["automatic"]), ("conflict", False))
        self.assertTrue(self.idx.check_action(self.db, b, automatic=True, identify=True)["pause"])
        self.assertFalse(self.idx.check_action(self.db, c, automatic=True, identify=True)["pause"])
        self.assertEqual(occupant["status"], "conflict")
        self.assertEqual(occupant["history"][-1]["reason"], "occupied")
        self.assertEqual(self.idx.lock_history[b.identity_lock.hex()]["did"], self.db)
        self.assertEqual(self.idx.lock_history[b.identity_lock.hex()]["retired"]["txid"], other.txid)
        self.assertFalse(self.idx.check_identity(self.da, d)["automatic"])
        # Even a second prohibited change does not resolve the earlier dispute.
        to_retired = change(self.da, move, move, Coin.at(self.fa, 3), b, a)
        add(self.idx, to_retired)
        self.assertEqual(self.idx.lock_status(b)["status"], "conflict")
        fresh = change(self.da, to_retired, to_retired, Coin.at(self.fa, 4), a, d)
        add(self.idx, fresh)
        self.assertEqual(self.idx.lock_status(b)["status"], "retired")
        self.assertEqual(self.idx.identity_status(self.db)["status"], "active")
        self.idx.rewind(3)
        self.assertEqual(self.idx.identity_status(self.db)["status"], "conflict")
        self.assertEqual(self.idx.identity_status(self.da)["reason"], "occupied")

    def test_two_applicants_invalid_second_cannot_finish(self):
        add(self.idx, self.ra, self.rb)
        sa = change(self.da, self.ra, self.fa, Coin.at(self.fa, 2), a, c, vm.START, 3)
        sb = change(self.db, self.rb, self.fb, Coin.at(self.fb, 2), b, c, vm.START, 3)
        add(self.idx, sa, sb)
        self.assertNotIn(c.identity_lock.hex(), self.idx.lock_history)
        self.assertEqual(self.idx.lock_status(c)["waiting"], self.da)
        self.assertEqual(self.idx.identity_history[self.db][-1]["reason"], "reserved")
        self.assertFalse(self.idx.identity_history[self.db][-1]["accepted"])
        cancel = change(self.da, sa, sa, Coin.at(self.fa, 3), a, c, vm.CANCEL, 3)
        add(self.idx, cancel)
        self.assertEqual(self.idx.lock_status(c)["status"], "unused")
        while self.idx.tip[0] < 722:
            add(self.idx)
        fb = change(self.db, sb, sb, Coin.at(self.fb, 3), b, c, vm.FINISH, 3)
        self.assertEqual(self.idx.check_identity(self.db, c, "finish")["reason"], "reserved")
        add(self.idx, fb)
        self.assertEqual(self.idx.identity_status(self.db)["status"], "conflict")
        self.assertIsNone(self.idx.lock_status(c)["first"])
        self.idx.rewind(3)
        while self.idx.tip[0] < 722:
            add(self.idx)
        fa = change(self.da, sa, sa, Coin.at(self.fa, 3), a, c, vm.FINISH, 3)
        self.assertEqual(self.idx.check_identity(self.da, c, "finish")["status"], "ok")
        add(self.idx, fb, fa)
        self.assertEqual(self.idx.lock_status(c)["first"], self.da)
        self.assertEqual(self.idx.lock_status(c)["later"], [self.db])
        self.assert_protected_owner()
        self.idx.rewind(2)
        add(self.idx, sb, sa, branch=2)
        self.assertEqual(self.idx.lock_status(c)["waiting"], self.db)
        self.assertEqual(self.idx.identity_status(self.da)["warning"], "reserved")

    def assert_protected_owner(self):
        owner = self.idx.identity_status(self.da)
        self.assertEqual((owner["status"], owner["reason"], owner["warning"]),
                         ("active", None, "shared-control"))
        self.assertTrue(owner["shared_control"])
        self.assertEqual(owner["conflict_role"], "first")
        self.assertFalse(owner["automatic"])
        self.assertTrue(owner["history"][-1]["accepted"])
        self.assertEqual(self.idx.identity_status(self.db)["conflict_role"], "later")
        for who in (self.da, self.db):
            for auto in (False, True):
                for identify in (False, True):
                    self.assertEqual(self.idx.check_action(
                        who, c, automatic=auto, identify=identify)["pause"], auto and identify)

    def test_reservation_rejects_direct_rotation_and_other_recovery(self):
        add(self.idx, self.ra, self.rb)
        sa = change(self.da, self.ra, self.fa, Coin.at(self.fa, 2), a, c, vm.START, 3)
        add(self.idx, sa)
        for phase in ("rotate", "start"):
            result = self.idx.check_identity(self.db, c, phase)
            self.assertEqual((result["status"], result["reason"]), ("conflict", "reserved"))
        rb_move = change(self.db, self.rb, self.fb, Coin.at(self.fb, 2), b, c)
        add(self.idx, rb_move)
        state = self.idx.lock_status(c)
        self.assertEqual((state["waiting"], state["first"], state["later"]), (self.da, None, [self.db]))
        self.assertFalse(self.idx.identity_history[self.db][-1]["accepted"])
        self.assertEqual(self.idx.identity_status(self.db)["credential"], (rb_move.txid, 0))
        self.assertTrue(self.idx.check_action(self.db, c, automatic=True, identify=True)["pause"])
        while self.idx.tip[0] < 722:
            add(self.idx)
        fa = change(self.da, sa, sa, Coin.at(self.fa, 3), a, c, vm.FINISH, 3)
        self.assertEqual(self.idx.check_identity(self.da, c, "finish")["status"], "ok")
        add(self.idx, fa)
        self.assertEqual(self.idx.lock_status(c)["first"], self.da)
        self.assertEqual(self.idx.lock_status(c)["later"], [self.db])
        self.assertIsNone(self.idx.lock_status(c)["waiting"])
        self.assert_protected_owner()
        self.assertEqual(self.idx.identity_status(self.db)["status"], "conflict")
        self.idx.rewind(3)
        self.assertEqual(self.idx.lock_status(c)["status"], "recovering")

    def test_missing_source_cannot_confirm_target(self):
        idx = ProtocolIndex(accounts=(a, b), complete=True)
        add(idx, self.fa, self.fb)
        add(idx, self.ra, self.rb)
        unknown = money(123, a)
        move = change(self.da, self.ra, unknown, Coin.at(self.fa, 2), a, b)
        add(idx, move)
        for who in (self.da, self.db):
            self.assertEqual(idx.identity_status(who)["status"], "pending")
            self.assertFalse(idx.identity_status(who)["automatic"])
        self.assertEqual(idx.check_identity(None, b, "register")["status"], "pending")
        self.assertEqual(idx.output_evidence(self.da, 0)["spender"], move.txid)
        self.assertEqual(idx.identity_history[self.da][-1]["txid"], move.txid)
        self.assertFalse(idx.conflicts)
        idx.rewind(2)
        self.assertEqual(idx.identity_status(self.db)["status"], "active")

    def test_no_lost_assignment_when_invalid_batch_aborts(self):
        idx = ProtocolIndex(complete=True)
        add(idx, self.fa)
        add(idx, self.ra)
        with self.assertRaises(ValueError):
            idx.register_descriptors(accounts=(a,), grants=(a,))
        self.assertFalse(idx.identities)
        self.assertEqual(idx.register_account(a), 1)
        self.assertEqual(idx.identity_status(self.da)["status"], "active")

    def test_conflicted_publication_preserves_physical_history_only(self):
        add(self.idx, self.ra, self.rb)
        move = change(self.da, self.ra, self.fa, Coin.at(self.fa, 2), a, b)
        add(self.idx, move)
        fee = Transaction((TxInput(ident(3791), 0),), (TxOutput(50000, b.lock),))
        note = Record.data(b"synthetic")
        publish = Transaction((Coin.at(self.rb).input(), Coin.at(fee).input()),
                              (self.rb.outputs[0], TxOutput(0, note.script)))
        add(self.idx, fee, publish)
        self.assertEqual(self.idx.records[publish.txid][0], self.db)
        self.assertEqual(self.idx.identity_history[self.db][-1]["reason"], "disputed-lock")
        fix = change(self.da, move, move, Coin.at(self.fa, 3), b, c)
        add(self.idx, fix)
        self.assertTrue(self.idx.identity_status(self.db)["automatic"])
        self.assertFalse(self.idx.identity_history[self.db][-1]["accepted"])

    def test_unknown_fee_source_cannot_resolve_prior_dispute(self):
        add(self.idx, self.ra, self.rb)
        move = change(self.da, self.ra, self.fa, Coin.at(self.fa, 2), a, b)
        add(self.idx, move)
        fix = change(self.da, move, move, Coin.at(money(997, b), 3), b, c)
        add(self.idx, fix)
        self.assertFalse(self.idx.resolutions)
        self.assertTrue(self.idx.check_action(self.db, b, automatic=True, identify=True)["pause"])
        self.assertEqual(self.idx.check_identity(None, c, "register")["status"], "pending")
        self.assertEqual(self.idx.identity_history[self.da][-1]["reason"], "missing-evidence")

    def test_late_grant_owner_only_and_complete_batch(self):
        idx = ProtocolIndex(complete=True)
        grant = Grant(a.keys[0], b.keys[0], a.lock, 100000, 1, 720)
        auth = Transaction((Coin.at(self.fa, 1).input(),),
                           (TxOutput(450000, grant.lock), TxOutput(0, grant.record.script)))
        add(idx, self.fa)
        add(idx, self.ra, auth)
        self.assertEqual(idx.register_grant(grant), 1)
        self.assertEqual(idx.missing[auth.txid], ["grant-owner:" + a.lock.hex()])
        self.assertEqual(idx.register_descriptors(accounts=(a, b, b), grants=(grant,)), 2)
        self.assertFalse(idx.missing)
        self.assertEqual(idx.authorizations[auth.txid].status, "active")
