"""Public proofs for ordinary coins and the RC2 account's daily spending branch."""
from typing import NamedTuple

from xchain import CScript, TxOutput, p2pqh, p2sh32, sha256, verify
from xchain.protocol import Account, Record
from xchain.protocol._account import parse_funds
from xchain.protocol.common import SEQUENCE
from xchain.transaction import FINAL

PROTOCOL_FEE = 50_000
DUST = 3829
LIMIT = 100_000


class Source(NamedTuple):
    script: bytes
    pub: bytes
    sig: bytes
    redeem: bytes | None

    def verifies(self, tx, i, prev):
        return (prev.script == self.script and
                verify(self.pub, tx.sighash(i, prev, self.redeem), self.sig, 'xctest2'))


def source(item):
    """Admit only canonical ALL|FORKID proofs. Never accept the paired or credential branch."""
    raw = item.script
    sig, pub = raw[3:2424], raw[2427:3740]
    if len(pub) != 1313 or pub[0] != 1 or sig[-1:] != b'\x41':
        raise ValueError('invalid proof size or type')
    if raw == CScript([sig, pub]):
        return Source(p2pqh(pub), pub, sig, None)
    # RC2 account.redeem uses PUSHDATA2. Rebuild and compare the entire proof.
    redeem = raw[3744:]
    if raw != CScript([sig, pub, 0, redeem]):
        raise ValueError('invalid selector or push')
    account = Account(*parse_funds(redeem))
    if account.keys[0] != sha256(pub):
        raise ValueError('not the daily key')
    return Source(p2sh32(redeem), pub, sig, redeem)


def funding_sources(tx, account, ordinary, daily, terms=None):
    """Identify an R8 funding output, including the old daily-P2PQH test allocation.

    Signatures must also be checked against each real prevout before authorizing
    a lock. A v2 transfer cannot change the template or choose arbitrary change.
    """
    outputs = tx.outputs
    if (tx.version != 2 or tx.locktime or tx.expiry or len(tx.inputs) > 26 or
            len(outputs) not in (2, 3) or outputs[0].script != account or
            len(tx.serialize()) > LIMIT):
        raise ValueError('not an R8 payment')
    if terms is None:
        terms = outputs[-1].script[-32:]
    if outputs[-1] != TxOutput(0, Record.data_hash(terms).script):
        raise ValueError('incorrect order record')
    sources = [source(item) for item in tx.inputs]
    legacy = len(sources) == 1 and sources[0].script == daily
    if legacy:
        if tx.inputs[0].sequence not in (SEQUENCE, FINAL):
            raise ValueError('incorrect legacy sequence')
    elif (not ordinary or any(s.script not in (ordinary, account) for s in sources) or
          any(item.sequence != FINAL for item in tx.inputs)):
        raise ValueError('incorrect funding source')
    if len(outputs) == 3 and (outputs[1].script != sources[-1].script or outputs[1].amount < DUST):
        raise ValueError('incorrect change')
    return sources
