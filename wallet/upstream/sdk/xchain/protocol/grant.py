"""One delegated native UTXO and a linear chain of budget-preserving successors."""
from dataclasses import dataclass, replace
from typing import Optional
from .. import script as s
from ..transaction import Transaction, TxOutput, TX_EXPIRY_VERSION
from .common import SEQUENCE, amount, fingerprint, fund, height, payee, sig_pair, signature_ops
from .records import AUTHORIZE, REVOKE, Record, integer, header

PERIOD = 720


def period(block):
    return (height(block) - 1) // PERIOD


@dataclass(frozen=True)
class Grant:
    owner: bytes
    delegate: bytes
    return_lock: bytes
    limit: int
    first: int
    last: int
    span: int = 6
    day: int = 0
    spent: int = 0
    recipient: Optional[bytes] = None

    def __post_init__(self):
        if fingerprint(self.owner) == fingerprint(self.delegate):
            raise ValueError("owner and delegate must differ")
        payee(self.return_lock)
        if self.recipient is not None:
            payee(self.recipient)
        amount(self.limit)
        if height(self.first) > height(self.last):
            raise ValueError("invalid grant window")
        integer(self.span, 0, PERIOD - 1, "span")
        integer(self.day, 0, period(self.last), "grant period")
        integer(self.spent, 0, self.limit, "spent")
        if self.spent and self.day < period(self.first):
            raise ValueError("spend before grant")

    @property
    def state(self):
        return self.day.to_bytes(4, "little") + self.spent.to_bytes(8, "little")

    @property
    def redeem(self):
        # Only the 12 byte state may change on the delegated path.
        ops = [self.state, s.OP_TOALTSTACK,
               s.OP_TXINPUTCOUNT, 1, s.OP_EQUALVERIFY,
               0, s.OP_UTXOTOKENCATEGORY, 0, s.OP_EQUALVERIFY,
               0, s.OP_OUTPUTTOKENCATEGORY, 0, s.OP_EQUALVERIFY,
               0, s.OP_OUTPUTVALUE, 0, s.OP_GREATERTHAN, s.OP_VERIFY,
               s.OP_IF] + signature_ops(self.owner)
        # Owner path ignores the spending window. Output one is a zero-value revocation receipt.
        ops += [s.OP_FROMALTSTACK, s.OP_DROP,
                s.OP_TXOUTPUTCOUNT, 2, s.OP_EQUALVERIFY,
                0, s.OP_OUTPUTBYTECODE, self.return_lock, s.OP_EQUALVERIFY,
                1, s.OP_OUTPUTTOKENCATEGORY, 0, s.OP_EQUALVERIFY,
                1, s.OP_OUTPUTVALUE, 0, s.OP_EQUALVERIFY,
                bytes([s.OP_RETURN, 73]) + header(REVOKE), 0, s.OP_OUTPOINTTXHASH, s.OP_CAT,
                0, s.OP_OUTPOINTINDEX, 2, s.OP_NUM2BIN, s.OP_CAT,
                s.OP_ACTIVEBYTECODE, s.OP_HASH256, s.OP_CAT,
                1, s.OP_OUTPUTBYTECODE, s.OP_EQUALVERIFY, s.OP_ELSE]
        ops += signature_ops(self.delegate)
        if self.recipient is not None:
            ops += [0, s.OP_OUTPUTBYTECODE, self.recipient, s.OP_EQUALVERIFY]
        # A nonfinal sequence enforces the lower bound. Expiry is inclusive.
        ops += [s.OP_TXVERSION, TX_EXPIRY_VERSION, s.OP_EQUALVERIFY,
                0, s.OP_INPUTSEQUENCENUMBER, SEQUENCE, s.OP_EQUALVERIFY,
                s.OP_TXLOCKTIME, self.first - 1, s.OP_GREATERTHANOREQUAL, s.OP_VERIFY,
                s.OP_TXEXPIRYHEIGHT, self.last, s.OP_LESSTHANOREQUAL, s.OP_VERIFY,
                s.OP_TXEXPIRYHEIGHT, s.OP_TXLOCKTIME, s.OP_SUB, 1, self.span+2, s.OP_WITHIN, s.OP_VERIFY,
                s.OP_TXLOCKTIME, PERIOD, s.OP_DIV,
                s.OP_TXEXPIRYHEIGHT, s.OP_1SUB, PERIOD, s.OP_DIV, s.OP_NUMEQUALVERIFY,
                # Decode prior day, spent. Use zero spend if rolling into a later period.
                s.OP_FROMALTSTACK, 4, s.OP_SPLIT, s.OP_BIN2NUM, s.OP_SWAP, s.OP_BIN2NUM,
                s.OP_TXLOCKTIME, PERIOD, s.OP_DIV,
                s.OP_2DUP, s.OP_LESSTHANOREQUAL, s.OP_VERIFY,
                s.OP_SWAP, s.OP_OVER, s.OP_NUMNOTEQUAL, s.OP_IF,
                    s.OP_SWAP, s.OP_DROP, 0, s.OP_SWAP,
                s.OP_ENDIF,
                4, s.OP_NUM2BIN, s.OP_SWAP,
                # Debit = old value - successor value, including the actual fee.
                0, s.OP_UTXOVALUE, s.OP_TXOUTPUTCOUNT, 2, s.OP_EQUAL, s.OP_IF,
                    1, s.OP_OUTPUTTOKENCATEGORY, 0, s.OP_EQUALVERIFY,
                    1, s.OP_OUTPUTVALUE, s.OP_DUP, 0, s.OP_GREATERTHAN, s.OP_VERIFY, s.OP_SUB,
                s.OP_ELSE, s.OP_TXOUTPUTCOUNT, 1, s.OP_EQUALVERIFY, s.OP_ENDIF,
                s.OP_DUP, 0, s.OP_GREATERTHAN, s.OP_VERIFY,
                s.OP_ADD, s.OP_DUP, self.limit, s.OP_LESSTHANOREQUAL, s.OP_VERIFY,
                8, s.OP_NUM2BIN, s.OP_CAT,
                s.OP_TXOUTPUTCOUNT, 2, s.OP_EQUAL, s.OP_IF,
                    12, s.OP_SWAP, s.OP_CAT, s.OP_ACTIVEBYTECODE, 13, s.OP_SPLIT, s.OP_NIP,
                    s.OP_CAT, s.OP_HASH256,
                    bytes([s.OP_HASH256, 32]), s.OP_SWAP, s.OP_CAT, bytes([s.OP_EQUAL]), s.OP_CAT,
                    1, s.OP_OUTPUTBYTECODE, s.OP_EQUALVERIFY,
                s.OP_ELSE, s.OP_DROP, s.OP_ENDIF,
                s.OP_ENDIF, s.OP_1]
        return s.CScript(ops)

    @property
    def lock(self):
        return s.p2sh32(self.redeem)

    @property
    def record(self):
        return Record(AUTHORIZE, self.owner + self.delegate + s.hash256(self.redeem))

    def create(self, coin, owner, fee, *, account=None, network="xctest2"):
        if self.day or self.spent or s.sha256(owner.pubkey) != self.owner:
            raise ValueError("authorization requires the initial state and owner")
        target = TxOutput(amount(coin.value - amount(fee)), self.lock)
        if account is not None:
            if self.return_lock != account.lock:
                raise ValueError("account mismatch")
            return account.pay(coin, owner, (target,), fee, record=self.record, network=network)
        if self.return_lock != s.p2pqh(owner.pubkey):
            raise ValueError("owner destination mismatch")
        return fund(coin, owner, (target, TxOutput(0, self.record.script)), fee, network=network)

    def available(self, block):
        current = period(block)
        if not self.first <= block <= self.last or current < self.day:
            return 0
        return self.limit - (self.spent if current == self.day else 0)

    def advance(self, value, dest, payment, fee, earliest, latest):
        """Plan a local spend with a positive fee. Returns None when fully spent."""
        return self._advance(value, dest, payment, fee, earliest, latest, confirmed=False)

    def _advance(self, value, dest, payment, fee, earliest, latest, *, confirmed):
        # A confirmed debit includes the actual fee, which may be zero.
        if (height(earliest) < self.first or height(latest) > self.last
                or not 0 <= latest-earliest <= self.span or period(earliest) != period(latest)):
            raise ValueError("invalid or cross-period transaction window")
        if payee(dest) != self.recipient and self.recipient is not None:
            raise ValueError("recipient outside grant")
        debit = amount(payment) + amount(fee, allow_zero=confirmed)
        remaining = self.available(earliest)
        if debit > amount(value) or debit > remaining:
            raise ValueError("insufficient funds or period limit including fees")
        if debit == value:
            return None
        return replace(self, day=period(earliest), spent=self.limit - remaining + debit)

    def spend(self, coin, delegate, dest, payment, fee, earliest, latest, *, network="xctest2"):
        """Return (signed transaction, successor Grant or None). Confirm before committing state."""
        coin.require(self.lock)
        new = self.advance(coin.value, dest, payment, fee, earliest, latest)
        outputs = (TxOutput(payment, dest),)
        if new:
            outputs += (TxOutput(coin.value - payment - fee, new.lock),)
        tx = Transaction((coin.input(),), outputs, locktime=earliest-1, expiry=latest)
        proof = sig_pair(tx, 0, coin, self.redeem, delegate, self.delegate, network)
        return tx.with_script(0, s.CScript(proof + [0, self.redeem])), new

    def revoke(self, coin, owner, fee, *, network="xctest2"):
        coin.require(self.lock)
        if coin.vout not in (0, 1):
            raise ValueError("grant output position")
        note = Record(REVOKE, coin.ref.encode() + s.hash256(self.redeem))
        tx = Transaction((coin.input(),), (TxOutput(amount(coin.value-amount(fee)), self.return_lock),
                                           TxOutput(0, note.script)))
        proof = sig_pair(tx, 0, coin, self.redeem, owner, self.owner, network)
        return tx.with_script(0, s.CScript(proof + [1, self.redeem]))
