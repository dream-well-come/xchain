"""Deterministic unsigned examples. No private data, wallet, or node access."""
import json
from pathlib import Path

from xchain import Transaction, TxInput, TxOutput, hash256, sha256
from xchain.protocol import Account, CREDENTIAL, Payment, Record, Reference, split
from xchain.protocol.records import ACCOUNT, PAID


def build():
    def proof(label):
        return sha256(('xchain-fixture-' + label).encode('ascii'))

    def point(label):
        return TxInput(proof(label).hex(), 513, sequence=0xfffffffe)

    def receipt(note):
        return TxOutput(0, note.script)

    def item(tx):
        return {'raw': tx.serialize().hex(), 'txid': tx.txid}

    a, b, commission = [
        Account(tuple(proof(role + user) for role in ('mobile', 'computer', 'card')))
        for user in ('01', '02', '03')]
    registration = Transaction((point('registration'),),
                               (TxOutput(CREDENTIAL, a.identity_lock), receipt(a.registration)))
    did = registration.txid
    rotation = Record(ACCOUNT, bytes.fromhex(did) + b'\x04' + hash256(b.credential))
    rotate = Transaction((TxInput(did, 0, sequence=0xfffffffe), point('balance'), point('fee')),
                         (TxOutput(CREDENTIAL, b.identity_lock), TxOutput(2_000_000, b.lock),
                          receipt(rotation)))
    source = b'XCAI public data sample\x00\xff'
    parent = Reference(point('registration').txid, 513)
    data = Record.data_hash(sha256(source), parent)
    if data != Record.data(source, parent):
        raise ValueError('data fingerprint mismatch')
    payout = split([(b.lock, 900_000), (commission.lock, 100_000)])
    terms = Payment(301, proof('claim-authority'), proof('refund-authority'), a.lock, proof('order'),
                    payout, 50_000)
    lock = Transaction((point('payment'),), (terms.output, receipt(terms.record)),
                       locktime=terms.block-1, expiry=terms.block)
    claim_note = Record(PAID, Reference(lock.txid, 0).encode() + hash256(terms.redeem))
    claim = Transaction((TxInput(lock.txid, 0, sequence=terms.wait),),
                        payout + (receipt(claim_note),), expiry=terms.deadline)
    refund = Transaction((TxInput(lock.txid, 0, sequence=0xfffffffe),),
                         (TxOutput(terms.principal, terms.refund_lock),), locktime=terms.deadline)
    return {
        'scope': 'unsigned encoding examples only, claim and refund are alternatives',
        'network': 'xctest2', 'version': '1.0.0rc2',
        'registration': item(registration), 'rotation': item(rotate),
        'lock': item(lock), 'claim': item(claim), 'refund': item(refund),
        'payment_script': terms.redeem.hex(), 'refund_lock': terms.refund_lock.hex(),
        'claim_authority': terms.claimant.hex(), 'refund_authority': terms.refund_key.hex(),
        'data': {'content': source.hex(), 'digest': sha256(source).hex(),
                 'parent_txid': parent.txid, 'parent_index': parent.index,
                 'record': data.encode().hex()},
    }


if __name__ == '__main__':
    path = Path(__file__).resolve().parents[1] / 'vectors' / 'interop.json'
    expected = json.loads(path.read_text(encoding='utf8'))
    if build() != expected:
        raise SystemExit('Python and saved fixtures differ')
    print('Python: registration, rotation, data, lock, claim and refund fixtures match')
