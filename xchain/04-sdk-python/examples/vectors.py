"""Public, deterministic native-transaction interoperability cases. No keys."""
import json
from xchain import Transaction, TxInput, TxOutput, TX_EXPIRY_VERSION, script_address, p2sh32
from xchain.protocol import Record, Reference


def vectors():
    # Synthetic public script bytes are for encoding tests, not as a spendable account.
    source = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
    redeem = b'\x51'
    txin = TxInput(source, 3, sequence=0xfffffffe)
    prev = TxOutput(900_000, p2sh32(redeem))
    payment = TxOutput(880_000, p2sh32(b'\x52'))
    record = Record.data(b'xChain SDK v1', Reference(source, 3))
    cases = []
    for version, expiry in ((2, 0), (TX_EXPIRY_VERSION, 0), (TX_EXPIRY_VERSION, 200)):
        tx = Transaction([txin], [payment, TxOutput(0, record.script)], 199, expiry, version)
        cases.append(dict(version=version, expiry=expiry if version != 2 else None,
                          encoded=tx.serialize().hex(), unsigned_txid=tx.txid,
                          digest_all_forkid=tx.sighash(0, prev, redeem).hex()))
    return dict(network="xctest2", prev_txid=source, prev_index=3,
                prev_redeem=redeem.hex(), prev_script=prev.script.hex(), prev_amount=prev.amount,
                payment_amount=payment.amount, payment_address=script_address(b'\x52'),
                payment_script=payment.script.hex(), locktime=199, sequence=txin.sequence,
                data_utf8='xChain SDK v1', record=record.encode().hex(),
                record_script=record.script.hex(), cases=cases)


if __name__ == '__main__':
    print(json.dumps(vectors(), indent=2))
