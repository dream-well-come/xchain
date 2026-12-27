"""Portable public fixtures. These fingerprints are constants, not signing keys."""
import json
from pathlib import Path
import sys
from xchain import sha256, TxInput, TxOutput, Transaction, p2sh32
from xchain.protocol import Account, Grant, Payment, Record, Reference, split
from xchain.protocol._account import waiting, waiting_funds


def build():
    # Public deterministic, synthetic identifiers. No key generation.
    def constant(n):
        return bytes([n]) * 32
    acc = Account(tuple(constant(i) for i in (1, 2, 3)))
    new = Account(tuple(constant(i) for i in (4, 5, 6)))
    ref = Reference(bytes(range(32)).hex(), 513)
    note = Record.data(b"example", ref)
    auth = Grant(acc.keys[0], new.keys[2], acc.lock, 1_000_000, 1, 1440)
    updated = auth.advance(2_000_000, new.lock, 400_000, 50_000, 714, 720)
    later = updated.advance(1_550_000, new.lock, 100_000, 50_000, 721, 721)
    terms = Payment(101, new.keys[0], acc.keys[0], acc.lock, constant(7),
                    split([(new.lock, 600_000), (auth.lock, 400_000)]), 50_000)
    tx = Transaction((TxInput(ref.txid,ref.index,sequence=0xfffffffe),),
                     (terms.output, TxOutput(0,terms.record.script)), locktime=100, expiry=101)
    prev = TxOutput(1_100_000, acc.lock)
    return {
        "public_ids": {"old": [x.hex() for x in acc.keys], "new": [x.hex() for x in new.keys]},
        "reference": {"txid": ref.txid, "index": ref.index, "wire": ref.encode().hex()},
        "records": {name: {"hex": record.encode().hex(), "script": record.script.hex()}
                    for name,record in [("registration",acc.registration),("data_example",note),
                                        ("authorization",auth.record),("payment_lock",terms.record)]},
        "templates": {name: {"redeem": raw.hex(), "p2sh32": p2sh32(raw).hex(),
                             "sha256": sha256(raw).hex(), "size": len(raw)}
                      for name,raw in [
                          ("identity", acc.credential), ("funds", acc.redeem),
                          ("pending_h101", waiting(acc.keys, new.keys, 101, 1440)),
                          ("pending_cash", waiting_funds()),
                          ("authorized",auth.redeem), ("debit_450000", updated.redeem),
                          ("rollover_150000", later.redeem), ("fixed_split",terms.redeem)]},
        "unsigned_lock": {"raw":tx.serialize().hex(), "prior":prev.serialize().hex(),
                          "digest": tx.sighash(0,prev,acc.redeem).hex()}
    }


if __name__ == "__main__":
    path = Path(__file__).with_name("vectors.json")
    if sys.argv[1:] == ["--write-new"]:
        with path.open("x",encoding="utf-8") as f:
            json.dump(build(),f,indent=2,sort_keys=True)
            f.write("\n")
    elif sys.argv[1:]:
        raise SystemExit("usage: python3 vectors.py [--write-new]")
    if json.loads(path.read_text(encoding="utf-8")) != build():
        raise SystemExit("protocol fixtures differ")
    print("Public XCAI fixtures match")
