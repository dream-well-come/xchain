"""Non-token coin selection is explicit. All amounts are integer base units."""
from dataclasses import dataclass
from .. import script as s
from ..transaction import Transaction, TxInput, TxOutput, MAX_MONEY
from .records import Reference, fixed, integer

HEIGHT_MAX = 499_999_999
SEQUENCE = 0xfffffffe


def amount(n, *, allow_zero=False):
    return integer(n, 0 if allow_zero else 1, MAX_MONEY, "amount outside native range")


def height(n):
    return integer(n, 1, HEIGHT_MAX, "block height")


def fingerprint(value):
    digest = fixed(value, 32, "expected SHA-256 fingerprint")
    if not any(digest):
        raise ValueError("empty fingerprint")
    return digest


def payee(script):
    if not isinstance(script, bytes) or not (
        (len(script) == 35 and script[:2] == bytes([s.OP_HASH256, 32]) and script[-1] == s.OP_EQUAL)
        or (len(script) == 37 and script[:3] == bytes([s.OP_DUP, s.OP_SHA256, 32])
            and script[-2:] == bytes([s.OP_EQUALVERIFY, s.OP_CHECKPQSIG]))):
        raise ValueError("expected a P2SH32 or P2PQH destination")
    return script


@dataclass(frozen=True)
class Coin:
    txid: str
    vout: int
    prevout: TxOutput

    def __post_init__(self):
        object.__setattr__(self, "txid", TxInput(self.txid, self.vout).txid)
        if not isinstance(self.prevout, TxOutput):
            raise ValueError("prevout")
        amount(self.prevout.amount)
        payee(self.prevout.script)

    @property
    def value(self):
        return self.prevout.amount

    @property
    def ref(self):
        return Reference(self.txid, self.vout)

    @classmethod
    def at(cls, tx, vout=0):
        integer(vout, 0, len(tx.outputs)-1, "vout")
        return cls(tx.txid, vout, tx.outputs[vout])

    def input(self, sequence=SEQUENCE):
        return TxInput(self.txid, self.vout, sequence=sequence)

    def require(self, script, value=None):
        if self.prevout.script != script or (value is not None and self.value != value):
            raise ValueError("coin does not match required lock or value")


def split(payments):
    """An ordered list of (locking script, amount) -> exact outputs."""
    out = tuple(TxOutput(amount(n), payee(dest)) for dest, n in payments)
    if not out or len({o.script for o in out}) != len(out):
        raise ValueError("empty split or duplicate recipient")
    amount(sum(o.amount for o in out))
    return out


def check_outputs(outputs):
    if (not isinstance(outputs, tuple) or any(not isinstance(out, TxOutput) for out in outputs)
            or split((out.script, out.amount) for out in outputs) != outputs):
        raise ValueError("expected tuple from split()")
    return sum(out.amount for out in outputs)


def check_fee(coin, outputs, fee):
    if coin.value != sum(o.amount for o in outputs) + amount(fee):
        raise ValueError("funds must equal output sum plus explicit fee")


def fund(coin, key, outputs, fee, *, network="xctest2", block=None):
    """Exact single P2PQH input, no implicit change or implicit fee."""
    coin.require(s.p2pqh(key.pubkey))
    outputs = tuple(outputs)
    check_fee(coin, outputs, fee)
    expiry = 0 if block is None else height(block)
    tx = Transaction((coin.input(),), outputs, locktime=max(expiry-1, 0), expiry=expiry)
    return tx.sign(0, coin.prevout, key, network=network)


def sig_pair(tx, idx, coin, redeem, key, expected, network):
    from ..crypto import checked_sign
    coin.require(s.p2sh32(redeem))
    pub = key.pubkey
    if s.sha256(pub) != expected:
        raise ValueError("signer does not match template")
    sig = checked_sign(key, tx.sighash(idx, coin.prevout, redeem), network,
                       pubkey=pub, keyword_network=True)
    return [sig, pub]


def signature_ops(who):
    return [s.OP_OVER, 2420, s.OP_SPLIT, s.OP_NIP, b"\x41", s.OP_EQUALVERIFY,
            s.OP_DUP, s.OP_SHA256, who, s.OP_EQUALVERIFY, s.OP_CHECKPQSIGVERIFY]


def exact_output(i, output):
    return [i, s.OP_OUTPUTTOKENCATEGORY, 0, s.OP_EQUALVERIFY,
            i, s.OP_OUTPUTVALUE, output.amount, s.OP_EQUALVERIFY,
            i, s.OP_OUTPUTBYTECODE, output.script, s.OP_EQUALVERIFY]
