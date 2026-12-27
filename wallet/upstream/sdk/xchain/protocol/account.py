"""Three independent keys. No recovery key material or signer is stored."""
from dataclasses import dataclass
from .. import script as s
from ..transaction import Transaction, TxOutput
from . import _account as vm
from .common import SEQUENCE, amount, check_fee, check_outputs, fingerprint, fund, height, sig_pair
from .records import ACCOUNT, IDENTITY, DATA, Record, fixed

CREDENTIAL = 100_000


@dataclass(frozen=True)
class Account:
    """Only public-key fingerprints, in phone / computer / recovery-card order."""
    keys: tuple
    delay: int = 1440

    def __post_init__(self):
        if not isinstance(self.keys, tuple):
            raise ValueError("tuple of three key fingerprints required")
        vm._validate(self.keys, self.delay)
        for item in self.keys:
            fingerprint(item)

    @classmethod
    def public(cls, phone, computer, card, delay=1440):
        pubs = (phone, computer, card)
        if any(fixed(pk, 1313, "public key")[0] != 1 for pk in pubs):
            raise ValueError("expected ML-DSA-44")
        return cls(tuple(s.sha256(k) for k in pubs), delay)

    @property
    def credential(self):
        return vm.identity(self.keys, self.delay)

    @property
    def redeem(self):
        return vm.funds(self.keys, self.delay)

    @property
    def identity_lock(self):
        return s.p2sh32(self.credential)

    @property
    def lock(self):
        return s.p2sh32(self.redeem)

    @property
    def registration(self):
        return Record(IDENTITY, b"\x01" + self.keys[0] + s.hash256(self.credential))

    def register(self, coin, phone, fee, *, network="xctest2"):
        if s.sha256(phone.pubkey) != self.keys[0]:
            raise ValueError("phone must register the credential")
        outputs = (TxOutput(CREDENTIAL, self.identity_lock), TxOutput(0, self.registration.script))
        return fund(coin, phone, outputs, fee, network=network)

    def pay(self, coin, phone, outputs, fee, *, network="xctest2", block=None, record=None):
        """Single phone signature, arbitrary native recipients; include change explicitly."""
        coin.require(self.lock)
        check_outputs(outputs)
        if record is not None:
            outputs += (TxOutput(0, record.script),)
        check_fee(coin, outputs, fee)
        h = 0 if block is None else height(block)
        tx = Transaction((coin.input(),), outputs, locktime=max(h - 1, 0), expiry=h)
        proof = sig_pair(tx, 0, coin, self.redeem, phone, self.keys[0], network)
        return tx.with_script(0, s.CScript(proof + [0, self.redeem]))

    def publish(self, credential, fee_coin, phone, record, fee, *, network="xctest2"):
        """Preserve the full credential while publishing a signed data entry."""
        credential.require(self.identity_lock, CREDENTIAL)
        fee_coin.require(self.lock, amount(fee))
        if record.kind != DATA:
            raise ValueError("publish expects a data record")
        tx = Transaction((credential.input(), fee_coin.input()),
                         (credential.prevout, TxOutput(0, record.script)))
        for i, (coin, raw) in enumerate(((credential, self.credential), (fee_coin, self.redeem))):
            proof = sig_pair(tx, i, coin, raw, phone, self.keys[0], network)
            tx = tx.with_script(i, s.CScript(proof + [0, raw]))
        return tx

    def transition(self, did, new, credential, balance, fee_coin, payer, fee, *,
                   phase, signers=(), start=None, network="xctest2"):
        """rotate=(phone, computer|card), start=(computer, card), cancel=(phone,), finish=()."""
        credential_raw, funds_raw = self.credential, self.redeem
        expected = {"rotate": vm.ROTATE, "start": vm.START, "cancel": vm.CANCEL, "finish": vm.FINISH}
        if phase not in expected or self.delay != new.delay or self == new:
            raise ValueError("invalid transition or destination")
        if phase != "rotate":
            height(start)
            height(start + self.delay)
            if self.keys[0] == new.keys[0]:
                raise ValueError("recovery must change phone")
        elif start is not None:
            raise ValueError("start is only for recovery")
        pending = phase in ("finish", "cancel")
        if pending:
            credential_raw = vm.waiting(self.keys, new.keys, start, self.delay)
            funds_raw = vm.waiting_funds()
            if (credential.txid, credential.vout, balance.vout) != (balance.txid, 0, 1):
                raise ValueError("paired outputs from the same recovery required")
        credential.require(s.p2sh32(credential_raw), CREDENTIAL)
        balance.require(s.p2sh32(funds_raw))
        fee_coin.require(s.p2pqh(payer.pubkey), amount(fee))
        target = self if phase == "cancel" else new
        id_target, cash_target = target.identity_lock, target.lock
        if phase == "start":
            id_target = s.p2sh32(vm.waiting(self.keys, new.keys, start, self.delay))
            cash_target = s.p2sh32(vm.waiting_funds())
        if not isinstance(did, str) or len(did) != 64 or did != did.lower():
            raise ValueError("DID must be the original registration txid")
        note = Record(ACCOUNT, bytes.fromhex(did) + bytes([expected[phase]]) + s.hash256(new.credential))
        sequence = self.delay if phase == "finish" else SEQUENCE
        expiry = start if phase == "start" else start + self.delay - 1 if phase == "cancel" else 0
        tx = Transaction((credential.input(sequence), balance.input(), fee_coin.input()),
                         (TxOutput(CREDENTIAL, id_target), TxOutput(balance.value, cash_target),
                          TxOutput(0, note.script)),
                         locktime=start-1 if phase == "start" else 0, expiry=expiry)
        proof = [] if pending else list(new.keys)
        if phase == "rotate":
            if len(signers) != 2:
                raise ValueError("two distinct signers required")
            second = 1 if s.sha256(signers[1].pubkey) == self.keys[1] else 2
            roles, flags = (0, second), [int(second == 1), vm.CHANGE]
        elif phase == "start":
            roles, flags = (1, 2), [vm.RECOVER]
        elif phase == "cancel":
            roles, flags = (0,), [1]
        else:
            roles, flags = (), [0]
        if len(signers) != len(roles):
            raise ValueError("incorrect signer count")
        for role, key in reversed(list(zip(roles, signers))):
            proof += sig_pair(tx, 0, credential, credential_raw, key, self.keys[role], network)
        tx = tx.with_script(0, s.CScript(proof + flags + [credential_raw]))
        tx = tx.with_script(1, s.CScript([funds_raw] if pending else [1, funds_raw]))
        return tx.sign(2, fee_coin.prevout, payer, network=network)

    def migration(self, known_funds, selected, unsettled=()):
        """User-provided inventory, not chain discovery. A transition moves one selected UTXO."""
        selected.require(self.lock)
        remaining = []
        seen = set()
        for coin in known_funds:
            coin.require(self.lock)
            if coin.ref in seen:
                raise ValueError("duplicate balance")
            seen.add(coin.ref)
            if coin.ref != selected.ref:
                remaining.append(coin)
            elif coin != selected:
                raise ValueError("inconsistent prevout")
        if selected.ref not in seen:
            raise ValueError("selected balance not in inventory")
        return {"moving": selected, "remaining": tuple(remaining),
                "remaining_amount": sum(c.value for c in remaining), "unsettled": tuple(unsettled)}
