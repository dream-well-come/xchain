"""Confirmed-chain inspection. No wallet, private keys, signing, or payment actions."""
from dataclasses import fields
from .local import GENESIS, anchor, pages
from ._tables import IndexErrorLocal
from .index import ProtocolIndex
from .account import Account
from .grant import Grant
from .payment import Payment
from .audit import permissions
from ..network import NetworkError
from ..transaction import TxOutput, TxInput


def public(obj):
    if isinstance(obj, bytes):
        return obj.hex()
    if isinstance(obj, (list, tuple)):
        return [public(v) for v in obj]
    if isinstance(obj, dict):
        return {k: public(v) for k, v in obj.items()}
    return obj


def descriptors(data):
    """Strict public JSON. Never import a wallet or guess missing conditions."""
    classes = {"accounts": Account, "grants": Grant, "payments": Payment}
    if type(data) is not dict or set(data) - classes.keys():
        raise ValueError("expected public conditions only")
    result = {}
    for name, cls in classes.items():
        result[name] = []
        for raw in data.get(name, []):
            if type(raw) is not dict or set(raw) - {f.name for f in fields(cls)}:
                raise ValueError("unexpected condition field")
            obj = dict(raw)
            for k, value in raw.items():
                if k == "keys":
                    obj[k] = tuple(bytes.fromhex(item) for item in value)
                elif k == "payments":
                    if any(set(o) != {"amount", "script"} for o in value):
                        raise ValueError("unexpected payment field")
                    obj[k] = tuple(TxOutput(o["amount"], bytes.fromhex(o["script"])) for o in value)
                elif k in ("owner", "delegate", "recipient", "return_lock", "claimant",
                           "refund_key", "refund_lock", "secret_hash") and value is not None:
                    obj[k] = bytes.fromhex(value)
            result[name].append(cls(**obj))
    return result


def _tx(view, txid):
    if hasattr(view, "tx"):
        return view.tx(txid)
    return next((t for _, t in view._history if t.txid == txid), None)


def _details(view, txid):
    tx = _tx(view, txid)
    if tx is None:
        return {"status": "unknown", "missing": ["transaction"]}
    inputs, prev = [], []
    for i in tx.inputs:
        parent = _tx(view, i.txid)
        val = parent.outputs[i.vout] if parent and i.vout < len(parent.outputs) else None
        inputs.append(dict(txid=i.txid, vout=i.vout, amount=val.amount if val else None))
        prev.append(val)
    return dict(view._locate(txid), status="confirmed", inputs=inputs,
                outputs=[dict(vout=n, amount=o.amount, script=o.script.hex() if o.amount else None)
                         for n, o in enumerate(tx.outputs)],
                fee=tx.fee(prev) if None not in prev else None)


def query(view, kind, ref=None, vout=0):
    """Use only the verified active history. Never infer identity from key agreement."""
    if kind == "status":
        return dict(complete=view.complete, missing=len(view.missing), identities=len(view.identities),
                    grants=len(view.authorizations), payments=len(view.payments), records=len(view.records))
    if kind == "balance":
        lock = bytes.fromhex(ref)
        if not lock:
            raise ValueError("provide the exact locking script")
        points = [dict(txid=k[0], vout=k[1], amount=o.amount) for k, o in view._live.items()
                  if o.script == lock]
        points.sort(key=lambda x: (x["txid"], x["vout"]))
        return dict(unspent=points, amount=sum(p["amount"] for p in points) if view.complete else None,
                    spend_access="unverified")
    ref = TxInput(ref, vout).txid
    if kind == "identity":
        info = view.identity_status(ref)
        locks = sorted((dict(lock=lock, **entry) for lock, entry in view.lock_history.items()
                        if entry["did"] == ref), key=lambda x: x["first"]["height"])
        return dict(info, formal_history=locks)
    if kind == "transaction":
        return _details(view, ref)
    if kind == "output":
        source = _tx(view, ref)
        amount = source.outputs[vout].amount if source and vout < len(source.outputs) else None
        return dict(view.output_evidence(ref, vout), amount=amount)
    if kind == "grant" and ref in view.authorizations:
        value = view.authorizations[ref]
        g = value.grant
        at = view.tip[0]+1
        state = value.status
        left = None if state == "unknown" else (g.available(at) if state == "active" else 0)
        if state == "active" and at > g.last:
            state = "expired"
        return dict(status=state, owner=g.owner.hex(), delegate=g.delegate.hex(), first=g.first,
                    last=g.last, recipient=public(g.recipient), limit=g.limit, period=g.day,
                    spent=g.spent, next_height=at, next_quota=left,
                    remaining=value.coin.value if value.coin else (None if state=="unknown" else 0))
    if kind == "payment" and ref in view._terms:
        p = view._terms[ref]
        e = view.output_evidence(ref, 0)
        state = view.payments[ref]
        at = view.tip[0]+1
        window = None
        if state == "locked" and e["status"] == "unspent":
            window = ("waiting" if at < p.block+p.wait else
                      "claim" if at <= p.deadline else "refund")
        settlement = _details(view, e["spender"]) if e["spender"] else None
        refund_account = next((a for a in view._accounts.values() if a.lock == p.refund_lock), None)
        return dict(status=state, source=_details(view, ref), evidence=e, next_window=window,
                    first_claim=p.block+p.wait, last_claim=p.deadline, first_refund=p.deadline+1,
                    principal=p.principal, contracted_fee=p.fee, split=[
                        dict(amount=o.amount, script=o.script.hex()) for o in p.payments],
                    roles=permissions(p, refund_account), settlement=settlement,
                    refund_output=(view.output_evidence(e["spender"], 0)
                                   if state == "refunded" and e["spender"] else None))
    if kind == "record" and ref in view.records:
        did, record = view.records[ref]
        event = next((v for v in view.identity_history[did] if v["txid"] == ref), None)
        parent = record.parent
        return dict(credential_source=did, accepted=bool(event and event["accepted"]),
                    fingerprint=record.body[1:33].hex(),
                    parent=dict(txid=parent.txid, vout=parent.index) if parent else None)
    if kind not in ("grant", "payment", "record"):
        raise ValueError("unknown lookup")
    return dict(status="unknown", missing=view.missing.get(ref, ["no-confirmed-evidence"]))


def _compare_all(view, fresh):
    """Full logical comparison, including event ordering, public terms and block bodies."""
    for name, expected in vars(fresh).items():
        if not isinstance(expected, dict) or name in ("_siblings", "_offset"):
            continue
        actual = getattr(view, name)
        if len(actual) != len(expected) or any(k not in expected or expected[k] != v
                                              for k, v in actual.items()):
            raise IndexErrorLocal("local state differs: " + name)
    for name in ("conflicts", "resolutions", "issues"):
        if list(getattr(view, name)) != getattr(fresh, name):
            raise IndexErrorLocal("event history differs: " + name)
    if set(view._hashes) != fresh._hashes:
        raise IndexErrorLocal("branch hashes differ")
    pos = 0
    for h in range(1, view.tip[0]+1):
        prev, txs = view.read_block(h, fresh._blocks[h])
        if prev != fresh._blocks.get(h-1, GENESIS):
            raise IndexErrorLocal("stored block disconnected")
        for tx in txs:
            if pos >= len(fresh._history) or fresh._history[pos] != (h, tx):
                raise IndexErrorLocal("block content differs")
            pos += 1
    if pos != len(fresh._history):
        raise IndexErrorLocal("incomplete transaction history")


def inspect(store, kind, ref=None, vout=0, *, client=None, verify=False, terms=None):
    """Compare against an independent replay of raw node history and public terms."""
    if verify and client is None:
        raise ValueError("replay requires a pinned node")
    target = anchor(client) if client else None
    with store.snapshot() as view:
        height, tip = view.tip
        if target and target != view.tip:
            raise NetworkError("sync before checking against node")
        result = query(view, kind, ref, vout)
        if verify:
            fresh = ProtocolIndex(network="xctest2", complete=True, **(terms or {}))
            for page in pages(client, 1, target, 32):
                for b in page:
                    fresh.connect_block(b["height"], b["block_hash"], b["transactions"],
                                        b["previous_hash"], network=b["network"])
            if not height or fresh.tip != target or query(fresh, kind, ref, vout) != result:
                raise IndexErrorLocal("independent replay differs; check history and public conditions")
            if kind == "status":
                _compare_all(view, fresh)
            if kind == "output":
                point = (ref, vout)
                if client.get_outputs([point], include_mempool=False)[0] != fresh._live.get(point):
                    raise IndexErrorLocal("node output differs")
        if target and anchor(client) != target:
            raise NetworkError("node changed while reading")
        return dict(network="xctest2", genesis=GENESIS, height=height, block_hash=tip,
                    tip_checked=bool(client), replay_matched=True if verify else None,
                    comparison=("all" if kind == "status" else kind) if verify else None,
                    pool_checked=False,
                    missing_records=len(view.missing), result=public(result))

