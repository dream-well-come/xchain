"""Capture only values, public references and script digests for an isolated native-coin run."""
from decimal import Decimal
from hashlib import sha256

from xchain import COIN, Transaction


def require(ok, label):
    if not ok:
        raise RuntimeError(label)


def _row(txid, vout, output):
    return dict(txid=txid, vout=vout, amount=output.amount,
                script_sha256=sha256(output.script).hexdigest())


class Receipt:
    """Keep the initial reward's descendants separate from other mining rewards."""
    def __init__(self, rpc, reward, fee):
        self.rpc = rpc
        self.fee = fee
        self.events = []
        self.reward = _row(reward.txid, reward.vout, reward.prevout)
        ref = reward.txid, reward.vout
        self.live = {ref: self.reward}
        self.tracked = {ref}
        self.snapshot(self.live)

    def confirm(self, block, expected, action):
        """Consume the node's confirmed bytes. Never include unlocking scripts in reports."""
        txid = expected.txid
        require(txid in block["tx"], action + " missing from block")
        raw = bytes.fromhex(self.rpc("getrawtransaction", txid, False, block["hash"]))
        tx = Transaction.parse(raw)
        require(tx == expected and raw == expected.serialize() and tx.txid == txid, "transaction readback")
        inputs = [self.live.pop((i.txid, i.vout)) for i in tx.inputs]
        outputs = [_row(txid, n, out) for n, out in enumerate(tx.outputs)]
        fee = sum(i["amount"] for i in inputs) - sum(o["amount"] for o in outputs)
        require(fee == self.fee, action + " fee mismatch")
        for n, row in enumerate(outputs):
            if row["amount"]:
                ref = txid, n
                self.tracked.add(ref)
                self.live[ref] = row
            else:
                require(tx.outputs[n].script.startswith(b"\x6a"), "unexpected zero-value output")
        self.events.append(dict(action=action, height=block["height"], block=block["hash"],
                                position=block["tx"].index(txid), txid=txid, inputs=inputs,
                                outputs=outputs, fee=fee, length=len(raw)))
        return tx

    def snapshot(self, expected):
        """Query the active chain only, including while a detached payment is back in the pool."""
        tip = self.rpc("getbestblockhash")
        rows = []
        for txid, vout in sorted(self.tracked):
            actual = self.rpc("gettxout", txid, vout, False)
            wanted = expected.get((txid, vout))
            if wanted is None:
                require(actual is None, "spent or detached output still active")
                continue
            require(actual and actual["bestblock"] == tip, "missing output or inconsistent tip")
            amount = Decimal(str(actual["value"])) * COIN
            script = bytes.fromhex(actual["scriptPubKey"]["hex"])
            require(amount == wanted["amount"] and sha256(script).hexdigest() == wanted["script_sha256"],
                    "UTXO readback")
            rows.append(dict(txid=txid, vout=vout, amount=int(amount), script_sha256=sha256(script).hexdigest()))
        require(len(rows) == len(expected) and self.rpc("getbestblockhash") == tip, "unstable snapshot")
        return rows

    def finish(self):
        rows = self.snapshot(self.live)
        require(not self.rpc("getrawmempool"), "mempool not clear")
        fees = sum(event["fee"] for event in self.events)
        remaining = sum(row["amount"] for row in rows)
        require(remaining + fees == self.reward["amount"], "all fees reconcile")
        return dict(events=sorted(self.events, key=lambda event: (event["height"], event["position"])),
                    initial_credit=self.reward["amount"], initial_output=self.reward,
                    checked_outputs=len(rows), final_utxos=rows, fees=fees, final_test_balance=remaining)
