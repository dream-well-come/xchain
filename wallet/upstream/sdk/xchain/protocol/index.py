"""Deterministic replay over confirmed native transactions in active-chain order.

Pass complete transaction ancestry for the referenced outputs. The node, not this
index, validates signatures, block membership and the active chain. Descriptors
contain public terms only. Missing descriptors never confer a right.
"""
from dataclasses import dataclass
from .. import script as s
from . import _account as vm
from .account import CREDENTIAL, Account
from .grant import Grant
from typing import Optional
from .common import Coin, SEQUENCE
from ._history import BranchHistory
from ._identity import IdentityPolicy, _script
from .records import Record, DATA, IDENTITY, ACCOUNT, AUTHORIZE, REVOKE, LOCK, PAID


@dataclass(frozen=True)
class Identity:
    account: Account
    credential: Coin
    pending: tuple = ()


@dataclass(frozen=True)
class Authorization:
    grant: Grant
    coin: Optional[Coin]
    status: str


def _standard_owner(digest):
    return s.CScript([s.OP_DUP, s.OP_SHA256, digest, s.OP_EQUALVERIFY, s.OP_CHECKPQSIG])


def _record(tx):
    notes = [o for o in tx.outputs if o.script[:1] == bytes([s.OP_RETURN])]
    if len(notes) == 1 and notes[0].amount == 0:
        try:
            return Record.parse(notes[0].script)
        except ValueError:
            pass
    return None


class ProtocolIndex(IdentityPolicy, BranchHistory):
    def __init__(self, *, accounts=(), grants=(), payments=(), network="xctest2", complete=False):
        self._accounts, self._grants, self._payments = {}, {}, {}
        self._init_history(network, complete)
        self._reset()
        self.register_descriptors(accounts=accounts, grants=grants, payments=payments)

    def _reset(self):
        self.identities, self.authorizations, self.payments, self.records = {}, {}, {}, {}
        self.issues = []
        self._live, self._linked, self._terms = {}, {}, {}
        self._reset_evidence()
        self._reset_policy()

    def _watch(self, kind, key, tx, n=0):
        previous = self._spent.get((tx.txid, n))
        if previous:
            # A credential consumed earlier in actual block order is not live.
            # Never replay that change out of sequence as an approved transition.
            self._clear(kind, key, previous, ["earlier-spend-in-block"])
        else:
            self._linked[tx.txid, n] = (kind, key)

    def _clear(self, kind, key, txid, gaps):
        self.issues.append((txid, "unrecognized-spend", key))
        self.missing[txid] = gaps or ["unrecognized-spend"]
        if kind == IDENTITY:
            tx = next(tx for _, tx in reversed(self._history) if tx.txid == txid)
            self._unresolved_identity(key, tx, _record(tx), self.missing[txid])
        elif kind == AUTHORIZE:
            old = self.authorizations[key]
            self.authorizations[key] = Authorization(old.grant, None, "unknown")
        else:
            self.payments[key] = "unknown"

    def _register(self, tx, note, prev):
        acc = self._accounts.get(note.body[33:])
        if acc is None or len(prev) != 1 or len(tx.outputs) != 2 or prev[0] is None:
            return False
        out = tx.outputs[0]
        if (out.script != acc.identity_lock or out.amount != CREDENTIAL
                or note != acc.registration
                or prev[0].script != _standard_owner(acc.keys[0])):
            return False
        if not self._registration(tx, acc):
            return True
        self.identities[tx.txid] = Identity(acc, Coin.at(tx))
        self._watch(IDENTITY, tx.txid, tx)
        return True

    def _identity(self, did, tx, note, prev, h):
        prior = self.identities[did]
        a = prior.account
        if (note is None or None in prev or tx.outputs[0].amount != CREDENTIAL
                or prev[0] != prior.credential.prevout
                or (tx.inputs[0].txid, tx.inputs[0].vout) != (prior.credential.txid, prior.credential.vout)):
            return False
        pending = ()
        if note.kind == DATA and not prior.pending:
            if (len(prev) != 2 or len(tx.outputs) != 2 or prev[1] is None or prev[1].script != a.lock
                    or tx.outputs[0].script != a.identity_lock):
                return False
            self.records[tx.txid] = (did, note)
            # Physical provenance stays queryable. Disputed publications cannot
            # acquire automatic attribution when the conflict is later resolved.
            action = self.check_action(did, a, automatic=True, identify=True)
            self._event(did, tx, "publish", target=a.identity_lock.hex(), reason=action["reason"],
                        prior=prior.credential.txid)
        elif note.kind == ACCOUNT:
            if (len(prev) != 3 or len(tx.outputs) != 3 or prev[1] is None
                    or tx.outputs[1].amount != prev[1].amount or note.body[:32].hex() != did):
                return False
            target = self._accounts.get(note.body[33:])
            op = note.body[32]
            if target is None or target == a or target.delay != a.delay:
                return False
            if prior.pending:
                selected, start = prior.pending
                if selected != target or tx.inputs[1].txid != tx.inputs[0].txid or tx.inputs[1].vout != 1:
                    return False
                if op == vm.CANCEL and h < start + a.delay:
                    dest = a
                elif op == vm.FINISH and h >= start + a.delay:
                    dest = target
                else:
                    return False
                locks = dest.identity_lock, dest.lock
            elif prev[1].script == a.lock and op == vm.START and tx.expiry == h and tx.locktime == h-1:
                if a.keys[0] == target.keys[0]:
                    return False
                dest, pending = a, (target, h)
                locks = (s.p2sh32(vm.waiting(a.keys, target.keys, h, a.delay)),
                         s.p2sh32(vm.waiting_funds()))
            elif prev[1].script == a.lock and op == vm.ROTATE:
                dest = target
                locks = dest.identity_lock, dest.lock
            else:
                return False
            if locks != (tx.outputs[0].script, tx.outputs[1].script):
                return False
            self._change(did, tx, prior, op, target)
            a = dest
        else:
            return False
        self.identities[did] = Identity(a, Coin.at(tx), pending)
        self._watch(IDENTITY, did, tx)
        return True

    def _authorize(self, tx, note, prev):
        g = self._grants.get(note.body[64:])
        if (g is None or g.day or g.spent or len(tx.outputs) != 2 or tx.outputs[0].script != g.lock
                or len(prev) != 1 or prev[0] is None or prev[0].script != g.return_lock
                or note != g.record or tx.outputs[0].amount <= 0):
            return False
        if g.return_lock != _standard_owner(g.owner) and not any(
                a.keys[0] == g.owner and a.lock == g.return_lock for a in self._accounts.values()):
            return False
        self.authorizations[tx.txid] = Authorization(g, Coin.at(tx), "active")
        self._watch(AUTHORIZE, tx.txid, tx)
        return True

    def _spend(self, key, tx, note, prev, h):
        prior = self.authorizations[key]
        g, coin = prior.grant, prior.coin
        if len(prev) != 1 or prev[0] != coin.prevout or not 1 <= len(tx.outputs) <= 2:
            return False
        out = tx.outputs[0]
        if note is not None:
            if (note.kind != REVOKE or note.parent != coin.ref or note.body[34:] != s.hash256(g.redeem)
                    or out.script != g.return_lock or not 0 < out.amount <= coin.value):
                return False
            self.authorizations[key] = Authorization(g, None, "revoked")
            return True
        if not (tx.locktime < h <= tx.expiry and tx.inputs[0].sequence == SEQUENCE):
            return False
        try:
            new = g._advance(coin.value, out.script, out.amount, tx.fee(prev),
                             tx.locktime+1, tx.expiry, confirmed=True)
        except ValueError:
            return False
        if len(tx.outputs) == 2 and new and tx.outputs[1].script == new.lock:
            self.authorizations[key] = Authorization(new, Coin.at(tx, 1), "active")
            self._watch(AUTHORIZE, key, tx, 1)
            return True
        if len(tx.outputs) == 1 and new is None:
            self.authorizations[key] = Authorization(g, None, "exhausted")
            return True
        return False

    def _lock(self, tx, note, h):
        payment = self._payments.get((h, note.body[4:]))
        if payment is None or not payment.accepts(tx, h):
            return False
        self._terms[tx.txid] = payment
        self.payments[tx.txid] = "locked"
        self._watch(LOCK, tx.txid, tx)
        return True

    def _settle(self, key, tx, note, prev, h):
        if len(prev) != 1 or prev[0] is None:
            return False
        payment = self._terms.get(key)
        if payment is None or payment.output != prev[0]:
            return False
        if (note is not None and note.kind == PAID and note.parent.txid == key and not note.parent.index
                and note.body[34:] == s.hash256(payment.redeem) and tx.outputs[:-1] == payment.payments
                and payment.block + payment.wait <= h <= tx.expiry <= payment.deadline):
            self.payments[key] = "claimed"
            return True
        if (h > payment.deadline and len(tx.outputs) == 1 and tx.outputs[0].script == payment.refund_lock
                and tx.outputs[0].amount == payment.principal):
            self.payments[key] = "refunded"
            return True
        return False

    def _gaps(self, tx, note, prev):
        gaps = [f"prevout:{i.txid}:{i.vout}" for i, out in zip(tx.inputs, prev) if out is None]
        if note is not None:
            if note.kind in (IDENTITY, ACCOUNT) and note.body[33:] not in self._accounts:
                gaps.append("account:" + note.body[33:].hex())
            elif note.kind == AUTHORIZE:
                g = self._grants.get(note.body[64:])
                if g is None:
                    gaps.append("grant:" + note.body[64:].hex())
                elif g.return_lock != _standard_owner(g.owner) and not any(
                        a.keys[0] == g.owner and a.lock == g.return_lock for a in self._accounts.values()):
                    gaps.append("grant-owner:" + g.return_lock.hex())
            elif note.kind == LOCK:
                h = int.from_bytes(note.body[:4], "little")
                if (h, note.body[4:]) not in self._payments:
                    gaps.append(f"payment:{h}:" + note.body[4:].hex())
        return gaps

    def _add_lock_gap(self, lock, gaps):
        self._unknown_lock[lock] = self._unknown_lock.get(lock, []) + gaps

    def _apply(self, h, tx):
        txid = tx.txid
        points = [(i.txid, i.vout) for i in tx.inputs]
        tracked = [self._linked.pop(p) for p in points if p in self._linked]
        prev = tuple(self._live.pop(p, self._siblings.get(p)) for p in points)
        for point in points:
            if point != ("00"*32, 0xffffffff):
                self._spent[point] = txid
        self._live.update({(txid, n): out for n, out in enumerate(tx.outputs)
                           if out.amount and (txid, n) not in self._spent})
        note = _record(tx)
        if tracked:
            gaps = self._gaps(tx, note, prev)
            if len(tracked) == 1:
                kind, key = tracked[0]
                check = {IDENTITY: self._identity, AUTHORIZE: self._spend, LOCK: self._settle}[kind]
                if check(key, tx, note, prev, h):
                    if gaps:
                        self.missing[txid] = gaps
                        if kind == IDENTITY:
                            self._unclear[key] = self._unclear.get(key, []) + gaps
                    return
            for kind, key in tracked:
                self._clear(kind, key, txid, gaps)
        elif points[0] in self._unknown_refs:
            did = self._unknown_refs.pop(points[0])
            gaps = self._gaps(tx, note, prev) + ["unresolved-credential:" + points[0][0]]
            self.missing[txid] = gaps
            self._unresolved_identity(did, tx, note, gaps)
        elif note is not None:
            if note.kind == IDENTITY:
                ok = self._register(tx, note, prev)
            elif note.kind == AUTHORIZE:
                ok = self._authorize(tx, note, prev)
            elif note.kind == LOCK:
                ok = self._lock(tx, note, h)
            elif note.kind == ACCOUNT and points[0][0] not in self._locations:
                gaps = self._gaps(tx, note, prev) or ["unresolved-credential"]
                self.missing[txid] = gaps
                self._add_lock_gap(_script(note.body[33:]), gaps)
                return
            else:
                return
            gaps = self._gaps(tx, note, prev)
            if gaps:
                self.missing[txid] = gaps
                if note.kind == IDENTITY:
                    self._unclear[txid] = gaps
                    self._unknown_refs[txid, 0] = txid
                    self._add_lock_gap(_script(note.body[33:]), gaps)
                    self._event(txid, tx, "register", target=_script(note.body[33:]),
                                reason="missing-evidence")
            if not ok:
                self.issues.append((txid, "unresolved-or-duplicate", note.kind))
