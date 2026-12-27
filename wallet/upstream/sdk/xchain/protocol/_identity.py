"""Identity policy on a verified branch. Never infer spend rights from a lock."""
from copy import deepcopy

from .. import script as s
from . import _account as vm
from .account import Account
from .records import ACCOUNT


_PHASES = {vm.START: "start", vm.CANCEL: "cancel", vm.FINISH: "finish", vm.ROTATE: "rotate"}


def _script(digest):
    return s.CScript([s.OP_HASH256, digest, s.OP_EQUAL]).hex()


def _lock(account):
    if not isinstance(account, Account):
        raise ValueError("public account descriptor required")
    return account.identity_lock.hex()


class IdentityPolicy:
    def _reset_policy(self):
        self.lock_history = {}      # first formal owner, never reassigned
        self.identity_history = {}  # physical credential events, even if disputed
        self.conflicts = []
        self.resolutions = []
        self._rejected = {}         # repeated registration does not create a DID
        self._unknown_refs = {}     # keep tracing credentials pending late evidence
        self._violations = {}       # (later DID, disputed lock) -> offending event
        self._unclear = {}          # missing evidence by DID
        self._unknown_lock = {}     # missing evidence by lock
        self._waiting = {}          # target lock -> first accepted applicant
        self._requests = {}         # DID -> actual request, including unapproved ones

    def _identity_gaps(self, did, lock):
        gaps = [] if self.complete else ["complete-history"]
        gaps += self._unclear.get(did, [])
        gaps += self._unknown_lock.get(lock, [])
        holder = self.lock_history.get(lock, {}).get("did")
        for person in (holder, self._waiting.get(lock)):
            if person:
                gaps += self._unclear.get(person, [])
        return sorted(set(gaps))

    def _ownership(self, did, lock, phase):
        # A later invalid request never becomes approved just because the first
        # was subsequently cancelled. Block rollback replays both from scratch.
        request = self._requests.get(did)
        if phase == "finish" and request and not request["accepted"]:
            return request["reason"], request["owners"]
        owner = self.lock_history.get(lock)
        if owner:
            original = owner["did"]
            if owner["retired"] is not None:
                return ("retired-self" if original == did else "retired-other"), [original]
            return ("unchanged" if original == did else "occupied"), [original]
        waiting = self._waiting.get(lock)
        if waiting is not None:
            if phase == "finish" and waiting == did:
                return None, []
            return "reserved", [waiting]
        if phase == "finish":
            return "unapproved-recovery", []
        later = [who for who, target in self._violations if target == lock]
        return ("disputed", later) if later else (None, [])

    def lock_status(self, account):
        """Separate first formal use, temporary reservation and disputed occupancy."""
        lock = _lock(account)
        owner = self.lock_history.get(lock)
        waiting = self._waiting.get(lock)
        later = [who for who, target in self._violations if target == lock]
        first = owner["did"] if owner else None
        missing = self._identity_gaps(first, lock)
        if later:
            state = "conflict"
        elif missing:
            state = "pending"
        elif owner:
            state = "retired" if owner["retired"] else "active"
        else:
            state = "recovering" if waiting else "unused"
        return dict(network=self.network, height=self.tip[0], block_hash=self.tip[1],
                    status=state, lock=lock, first=first, later=later, waiting=waiting,
                    missing=missing, history=deepcopy(owner))

    def check_action(self, did, account, *, automatic, identify):
        """Conflict interlock only. Absence of a pause never grants spending authority.

        Supply the exact lock the action depends on, not the user's newest lock.
        An independent original-terms spend must verify its own conditions.
        """
        if type(automatic) is not bool or type(identify) is not bool:
            raise ValueError("automatic and identify must be bool")
        info = self.lock_status(account)
        missing = self._identity_gaps(did, info["lock"])
        if did not in self.identities:
            missing.append("credential")
        why = None
        if automatic and identify:
            if info["later"]:
                why = "disputed-lock"
            elif missing or info["missing"]:
                why = "missing-evidence"
        return dict(info, did=did, automatic=automatic, identify=identify, reason=why,
                    pause=why is not None, missing=sorted(set(missing + info["missing"])))

    def check_identity(self, did, account, phase="rotate"):
        """Pre-signing target check, considering the next possible inclusion height.

        Registration uses did=None. Cancellation uses the previously requested
        target, as in Account.transition. A successful check is not a signature.
        """
        if phase not in ("register", *_PHASES.values()):
            raise ValueError("known phase required")
        lock = _lock(account)
        prior = self.identities.get(did)
        anchor, block_hash = self.tip
        missing = self._identity_gaps(did, lock)
        reason, owners = self._ownership(did, lock, phase)

        def decision(status, why):
            automatic = status == "ok"
            if automatic and prior:
                action = self.check_action(did, prior.account, automatic=True, identify=True)
                automatic = not prior.pending and not action["pause"]
            return dict(status=status, reason=why, automatic=automatic, owners=list(owners),
                        missing=sorted(set(missing)), network=self.network, height=anchor,
                        block_hash=block_hash, did=did, phase=phase, lock=lock)

        if phase == "register":
            if did is not None:
                raise ValueError("pass None for a new registration")
        elif prior is None:
            missing.append("credential")
            return decision("pending", "missing-credential")
        else:
            original = prior.account
            missing += self._unknown_lock.get(_lock(original), [])
            if account.delay != original.delay or account == original:
                return decision("invalid", "invalid-target")
            if phase in ("finish", "cancel"):
                if not prior.pending or prior.pending[0] != account:
                    return decision("invalid", "wrong-recovery")
                if phase == "cancel":
                    missing = self._identity_gaps(did, _lock(original))
                if not missing and (anchor + 1 >= prior.pending[1] + original.delay) != (phase == "finish"):
                    return decision("invalid", "wrong-height")
                if phase == "cancel":
                    return decision("pending", "missing-evidence") if missing else decision("ok", None)
            elif prior.pending:
                return decision("invalid", "recovery-in-progress")
            elif phase == "start" and account.keys[0] == original.keys[0]:
                return decision("invalid", "same-phone")
        if missing:
            return decision("pending", "missing-evidence")
        if reason:
            return decision("conflict", reason)
        return decision("ok", None)

    def identity_status(self, did):
        """The summary flag is not a blanket freeze; use check_action per operation."""
        item = self.identities.get(did)
        lock = _lock(item.account) if item else None
        rejected = self._rejected.get(did)
        if rejected:
            lock = rejected["target"]
        missing = self._identity_gaps(did, lock)
        if not item and not rejected:
            missing.append("credential")
        pending_target = warning = None
        if item and item.pending:
            pending_target = _lock(item.pending[0])
            warning, _ = self._ownership(did, pending_target, "finish")
            missing += self._unknown_lock.get(pending_target, [])
        related = [rejected] if rejected else []
        # _violations stores the FIRST event of each unresolved pair. Its
        # reservation exception does not extend to later, independent moves.
        # Read only affected identities. Old saved histories use this format too.
        open_pairs = {}
        for (who, target), event in self._violations.items():
            original = self.lock_history.get(target, {}).get("did")
            if who == did or original == did or (lock == target and item):
                open_pairs.setdefault(who, {})[target] = event["txid"]
        for who, anchors in open_pairs.items():
            active = set()
            for event in self.identity_history.get(who, ()):
                target = event.get("target")
                if target not in anchors:
                    continue
                if event["txid"] == anchors[target]:
                    active.add(target)
                # Requests alone do not move an actual credential to a lock.
                if (target in active and event["phase"] in ("rotate", "finish")
                        and not event["accepted"]):
                    related.append(event)
            if len(active) != len(anchors):
                raise ValueError("incomplete conflict history")
        if open_pairs:
            related.sort(key=lambda e: (e["height"], e["position"]))
        # An unrecognised claim against this very reservation cannot transfer
        # blame. Keep the shared-control interlock on the actual disputed lock.
        def against_reservation(event):
            owner = self.lock_history.get(event["target"], {})
            return (owner.get("did") == did and event["did"] != did
                    and event["reason"] == "reserved" and event.get("reservation")
                    and event["reservation"] == owner.get("recovery_request"))

        blocking = [event for event in related if not against_reservation(event)]
        if blocking:
            status, reason = "conflict", blocking[0]["reason"]
        elif missing:
            status, reason = "pending", "missing-evidence"
        elif item.pending:
            status, reason = "recovering", warning or "waiting"
        else:
            status, reason = "active", None
        role = ("later" if any(e["did"] == did for e in related) else
                "first" if related else None)
        if related and not blocking:
            warning = warning or "shared-control"
        h, tip_hash = self.tip
        return dict(did=did, network=self.network, height=h, block_hash=tip_hash, status=status,
                    reason=reason, automatic=status == "active" and not related,
                    conflict_role=role, shared_control=any(e["phase"] in ("rotate", "finish")
                                                           for e in related),
                    missing=sorted(set(missing)),
                    credential=(item.credential.txid, item.credential.vout) if item else None,
                    lock=lock, pending_target=pending_target, warning=warning,
                    history=deepcopy(self.identity_history.get(did, [])), conflicts=deepcopy(related))

    def _event(self, did, tx, phase, *, target=None, reason=None, owners=(), prior=None, reservation=None):
        first = self.lock_history.get(target, {}).get("did")
        event = dict(self._locate(tx.txid), did=did, phase=phase, target=target,
                     input_credential=prior, output_script=tx.outputs[0].script.hex(),
                     output_amount=tx.outputs[0].amount, owners=list(owners), first=first,
                     later=did if reason and reason != "missing-evidence" else None,
                     accepted=reason is None, reason=reason)
        if reservation:
            event["reservation"] = reservation
        self._remember(did, event)
        return event

    def _remember(self, did, event):
        self.identity_history.setdefault(did, []).append(event)

    def _activate(self, did, tx, lock):
        if lock in self.lock_history:
            raise ValueError("formal ownership is immutable")
        location = self._locate(tx.txid)
        self.lock_history[lock] = dict(did=did, first=location, retired=None)
        if self._unknown_lock.get(lock) or self._unclear.get(did):
            # Without complete ancestry the apparent transfer cannot lift holds.
            self._unclear[did] = self._unclear.get(did, []) + self._unknown_lock.get(lock, [])
            return
        # The original owner leaving never clears a dispute. Only the party
        # responsible for it moving to a never-used lock clears their claims.
        for key, event in list(self._violations.items()):
            if key[0] == did:
                self.resolutions.append(dict(location, did=did, reason="fresh-lock",
                                             conflict=event["txid"], lock=key[1], target=lock))
                del self._violations[key]

    def _registration(self, tx, account):
        lock = _lock(account)
        reason, owners = self._ownership(None, lock, "register")
        if reason:
            event = self._event(tx.txid, tx, "register", target=lock, reason=reason, owners=owners)
            self._rejected[tx.txid] = event
            self.conflicts.append(event)
            self.issues.append((tx.txid, reason, owners[0]))
            return False
        self._activate(tx.txid, tx, lock)
        self._event(tx.txid, tx, "register", target=lock)
        return True

    def _change(self, did, tx, prior, op, target):
        old, lock, phase = _lock(prior.account), _lock(target), _PHASES[op]
        reason, owners = self._ownership(did, lock, phase)
        reservation = None
        if reason == "reserved" and owners:
            reservation = self._requests.get(owners[0], {}).get("txid")
        if op in (vm.CANCEL, vm.FINISH):
            request = self._requests.pop(did)
            reservation = request.get("reservation") if op == vm.FINISH else None
            if self._waiting.get(lock) == did:
                del self._waiting[lock]
            if op == vm.CANCEL:
                reason, owners = None, []
                self.resolutions.append(dict(self._locate(tx.txid), did=did, reason="cancel",
                                             request=request["txid"], target=lock))
        if op in (vm.ROTATE, vm.FINISH):
            # A disputed occupant cannot retire or reassign the original owner's lock.
            former = self.lock_history.get(old)
            if former and former["did"] == did and former["retired"] is None:
                self.lock_history[old] = dict(former, retired=self._locate(tx.txid))
            if not reason:
                self._activate(did, tx, lock)
                if op == vm.FINISH:
                    self.lock_history[lock] = dict(self.lock_history[lock], recovery_request=request["txid"])
        event = self._event(did, tx, phase, target=lock, reason=reason, owners=owners,
                            prior=prior.credential.txid, reservation=reservation)
        if reason:
            self.conflicts.append(event)
            self.issues.append((tx.txid, reason, did))
            if op in (vm.ROTATE, vm.FINISH):
                self._violations.setdefault((did, lock), event)
        if op == vm.START:
            self._requests[did] = event
            if not reason:
                self._waiting[lock] = did

    def _unresolved_identity(self, did, tx, note, gaps):
        previous = self.identities.pop(did, None)
        self._unclear[did] = sorted(set(self._unclear.get(did, [])) | set(gaps))
        if previous and previous.pending:
            waiting = _lock(previous.pending[0])
            self._unknown_lock[waiting] = self._unknown_lock.get(waiting, []) + gaps
        lock = _script(note.body[33:]) if note and note.kind == ACCOUNT else None
        if lock:
            self._unknown_lock[lock] = self._unknown_lock.get(lock, []) + gaps
        self._unknown_refs[tx.txid, 0] = did
        self._event(did, tx, "unresolved", target=lock, reason="missing-evidence",
                    prior=previous.credential.txid if previous else tx.inputs[0].txid)
