"""Height-bound conditional payments and native fixed-amount splits."""
from dataclasses import dataclass
from .. import script as s
from ..transaction import Transaction, TxOutput, TX_EXPIRY_VERSION
from .common import (amount, check_outputs, exact_output, fingerprint, fund, height, payee,
                     sig_pair, signature_ops)
from .records import LOCK, PAID, Record, fixed, header, integer


@dataclass(frozen=True)
class Payment:
    """A single condition releases the entire ordered set of recipients or refunds principal."""
    block: int
    claimant: bytes
    refund_key: bytes
    refund_lock: bytes
    secret_hash: bytes
    payments: tuple
    fee: int
    wait: int = 6
    margin: int = 36

    def __post_init__(self):
        height(self.block)
        height(self.margin)
        height(self.deadline)
        integer(self.wait, 6, min(self.margin, 65535), "wait must be at least six blocks and fit the window")
        for digest in (self.claimant, self.refund_key, self.secret_hash):
            fingerprint(digest)
        if self.claimant == self.refund_key:
            raise ValueError("distinct claim and refund authorities required")
        payee(self.refund_lock)
        amount(check_outputs(self.payments) + amount(self.fee))
        if any(o.script == self.refund_lock for o in self.payments):
            raise ValueError("refund destination duplicated in split")

    @property
    def deadline(self):
        return self.block + self.margin

    @property
    def principal(self):
        return sum(o.amount for o in self.payments)

    @property
    def value(self):
        return self.principal + self.fee

    @property
    def redeem(self):
        count = len(self.payments)
        # A zero-value receipt commits to the actual input and its lock digest.
        # The payment always occupies vout=0, so 16-bit record references suffice.
        ops = [
            s.OP_TXINPUTCOUNT, 1, s.OP_EQUALVERIFY,
            0, s.OP_OUTPOINTINDEX, 0, s.OP_EQUALVERIFY,
            0, s.OP_UTXOTOKENCATEGORY, 0, s.OP_EQUALVERIFY,
            0, s.OP_UTXOVALUE, self.value, s.OP_EQUALVERIFY,
            s.OP_IF, s.OP_SIZE, 32, s.OP_EQUALVERIFY,
            s.OP_SHA256, self.secret_hash, s.OP_EQUALVERIFY,
            s.OP_TXVERSION, TX_EXPIRY_VERSION, s.OP_EQUALVERIFY,
            s.OP_TXEXPIRYHEIGHT, s.OP_DUP, s.OP_0NOTEQUAL, s.OP_VERIFY,
            self.deadline, s.OP_LESSTHANOREQUAL, s.OP_VERIFY,
            self.wait, s.OP_CHECKSEQUENCEVERIFY, s.OP_DROP,
        ] + signature_ops(self.claimant) + [s.OP_TXOUTPUTCOUNT, count + 1, s.OP_EQUALVERIFY]
        for i, out in enumerate(self.payments):
            ops += exact_output(i, out)
        ops += [count, s.OP_OUTPUTTOKENCATEGORY, 0, s.OP_EQUALVERIFY,
                count, s.OP_OUTPUTVALUE, 0, s.OP_EQUALVERIFY,
                bytes([s.OP_RETURN, 73]) + header(PAID),
                0, s.OP_OUTPOINTTXHASH, s.OP_CAT, b"\x00\x00", s.OP_CAT,
                s.OP_ACTIVEBYTECODE, s.OP_HASH256, s.OP_CAT,
                count, s.OP_OUTPUTBYTECODE, s.OP_EQUALVERIFY,
                s.OP_ELSE, self.deadline, s.OP_CHECKLOCKTIMEVERIFY, s.OP_DROP]
        ops += signature_ops(self.refund_key) + [s.OP_TXOUTPUTCOUNT, 1, s.OP_EQUALVERIFY]
        ops += exact_output(0, TxOutput(self.principal, self.refund_lock))
        return s.CScript(ops + [s.OP_ENDIF, s.OP_1])

    @property
    def output(self):
        return TxOutput(self.value, s.p2sh32(self.redeem))

    @property
    def record(self):
        return Record(LOCK, self.block.to_bytes(4, "little") + s.hash256(self.redeem))

    def create(self, funding, payer, fee, *, account=None, network="xctest2"):
        """Lock height is pinned. If missed, rebuild both the script and signature."""
        if account is not None:
            return account.pay(funding, payer, (self.output,), fee, block=self.block,
                               record=self.record, network=network)
        return fund(funding, payer, (self.output, TxOutput(0, self.record.script)), fee,
                    block=self.block, network=network)

    def accepts(self, tx, confirmed_height):
        return (confirmed_height == self.block and tx.locktime == self.block - 1 and tx.expiry == self.block
                and len(tx.inputs) == 1 and tx.inputs[0].sequence != 0xffffffff
                and tx.outputs == (self.output, TxOutput(0, self.record.script)))

    def _check(self, coin):
        coin.require(self.output.script, self.value)
        if coin.vout != 0:
            raise ValueError("payment must be output zero")

    def claim(self, coin, signer, secret, *, network="xctest2"):
        self._check(coin)
        if s.sha256(fixed(secret, 32, "secret")) != self.secret_hash:
            raise ValueError("secret commitment mismatch")
        record = Record(PAID, coin.ref.encode() + s.hash256(self.redeem))
        tx = Transaction((coin.input(self.wait),), self.payments + (TxOutput(0, record.script),),
                         expiry=self.deadline)
        proof = sig_pair(tx, 0, coin, self.redeem, signer, self.claimant, network)
        return tx.with_script(0, s.CScript(proof + [secret, 1, self.redeem]))

    def refund(self, coin, signer, *, network="xctest2"):
        self._check(coin)
        tx = Transaction((coin.input(),), (TxOutput(self.principal, self.refund_lock),),
                         locktime=self.deadline)
        proof = sig_pair(tx, 0, coin, self.redeem, signer, self.refund_key, network)
        return tx.with_script(0, s.CScript(proof + [0, self.redeem]))
