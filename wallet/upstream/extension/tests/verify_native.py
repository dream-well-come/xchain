"""Independent SDK oracle for synthetic public inputs and signed test transactions."""
import json
import sys
from dataclasses import replace
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "sdk"))

from xchain import (
    CScript, Key, Transaction, TxOutput, address, address_script, script_address, verify,
)


def check(payment):
    q, raw = payment["q"], bytes.fromhex(payment["raw"])
    tx = Transaction.parse(raw)
    assert tx.version == 2 and tx.locktime == 0 and tx.expiry == 0
    assert tx.serialize() == raw and tx.txid == payment["txid"]
    assert len(tx.inputs) == len(q["inputs"])
    source = address_script(payment["source"])
    expected = [TxOutput(q["amount"], address_script(q["to"]))]
    if q["change"]:
        expected.append(TxOutput(q["change"], source))
    assert tx.outputs == tuple(expected)
    previous = [TxOutput(item["amount"], bytes.fromhex(item["script"])) for item in q["inputs"]]
    assert tx.fee(previous) == q["fee"]

    changed = replace(tx, outputs=(replace(tx.outputs[0], amount=q["amount"] + 1), *tx.outputs[1:]))
    for i, (item, coin, prev) in enumerate(zip(tx.inputs, q["inputs"], previous)):
        assert prev.script == source
        assert (item.txid, item.vout, item.sequence) == (coin["txid"], coin["vout"], 0xffffffff)
        sig = item.script[3:3 + 2421]
        pub = item.script[3 + 2421 + 3:]
        assert len(sig) == 2421 and sig[-1] == 0x41
        assert len(pub) == 1313 and pub[0] == 1
        assert CScript([sig, pub]) == item.script
        assert address(pub) == payment["source"]
        digest = tx.sighash(i, prev)
        assert verify(pub, digest, sig, "xctest2")
        assert not verify(pub, digest, sig, "xcpriv")
        assert not verify(pub, changed.sighash(i, prev), sig, "xctest2")
        assert not verify(pub, tx.sighash(i, replace(prev, amount=prev.amount + 1)), sig, "xctest2")
        assert not verify(pub, digest, sig[:-1] + b"\x00", "xctest2")


def main(data):
    if "payments" in data:
        for payment in data["payments"]:
            check(payment)
        return {"checked": len(data["payments"])}
    pub = Key.generate().pubkey
    return {
        "sourceScript": address_script(data["source"]).hex(),
        "destination": address(pub),
        "wrongNetwork": address(pub, "xcpriv"),
        "scriptAddress": script_address(b"\x51"),
    }


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Assertions must be enabled")
    print(json.dumps(main(json.load(sys.stdin))))

