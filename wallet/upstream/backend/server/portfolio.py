"""A single validated tip/pool view of two independent payment scripts."""
from xchain import TX_EXPIRY_VERSION, Transaction, TxOutput
from xchain.protocol import Record
from xchain.protocol.common import SEQUENCE
from xchain.protocol.records import LOCK
from xchain.team import GENESIS

from .ledger import receiver_address, require, sh32
from .spending import PROTOCOL_FEE, funding_sources


def _orders(index, reader, status, ordinary, protocol, daily):
    # Older indexes omitted OP_RETURN payloads. Verify order records from
    # the same chain and mempool view as the underlying indexed balances.
    # A claim keeps the buyer's principal locked until confirmation, whereas
    # a pending refund to this account already appears in its incoming total.
    rows = index.q("""
        SELECT f.id, fb.hash, l.id, lb.hash, l.h,
               l.state='confirmed' AND l.fee=? AND NOT EXISTS (
                   SELECT 1 FROM spends a JOIN txs spend ON spend.id=a.tx
                   WHERE a.prev=l.id AND a.n=0 AND
                     (spend.state='confirmed' OR EXISTS (
                         SELECT 1 FROM outputs refund
                         WHERE refund.tx=a.tx AND refund.n=0 AND refund.script=o.script
                     ))
               ) AS live,
               (SELECT ret.amount FROM outputs ret WHERE ret.tx=l.id AND ret.n=0 AND ret.script=?
                  AND NOT EXISTS (SELECT 1 FROM outputs extra WHERE extra.tx=l.id AND extra.n>0)
                  AND (SELECT COUNT(*) FROM spends i WHERE i.tx=l.id)=1) AS returned
        FROM outputs o
        JOIN txs f ON f.id=o.tx LEFT JOIN blocks fb ON fb.h=f.h
        LEFT JOIN spends s ON s.prev=o.tx AND s.n=0
        LEFT JOIN txs l ON l.id=s.tx LEFT JOIN blocks lb ON lb.h=l.h
        WHERE o.script=? AND o.n=0 AND f.state IN ('confirmed','pending') AND f.fee=?
          AND EXISTS (SELECT 1 FROM outputs note WHERE note.tx=o.tx AND note.amount=0)
        """, (PROTOCOL_FEE, ordinary, protocol, PROTOCOL_FEE)).fetchall()
    requests = [(row[0], False, row[1]) if row[1] else (row[0], False) for row in rows]
    requests.extend((row[2], False, row[3]) for row in rows if row['live'])
    view = ('xctest2', GENESIS, status['tip'], status['height']+1)
    _, raw = reader._read_many('getrawtransaction', requests, view)
    contracts = {}
    for (tid, *_), encoded in zip(requests, raw, strict=True):
        tx = Transaction.parse(bytes.fromhex(encoded))
        require(tid == tx.txid)
        contracts[tid] = tx
    movements = {}
    reserved = set()
    locked = 0
    legacy = b'\x76\xa8\x20' + bytes.fromhex(daily) + b'\x88\xbd' if daily else None
    for tid, block, child, _, height, live, returned in rows:
        funding = contracts[tid]
        try:
            sources = funding_sources(funding, protocol, ordinary, legacy)
        except ValueError:
            continue
        # The node has already verified the signatures. Match *every* actual
        # input script to the declared signer, not just the output address.
        if any(tuple(index.q("SELECT script FROM outputs WHERE tx=? AND n=?",
                             (item.txid, item.vout)).fetchone()) != (proof.script,)
               for item, proof in zip(funding.inputs, sources, strict=True)):
            continue
        movements[tid] = ('funding', funding.outputs[0].amount)
        if returned:
            movements[child] = ('release', returned)
        if not child and block:
            reserved.add((tid, 0))
        if not live:
            continue
        tx = contracts[child]
        out = tx.outputs[0]
        if (tx.version == TX_EXPIRY_VERSION and tx.locktime == height-1 and tx.expiry == height
                and len(tx.inputs) == 1 and tx.inputs[0].sequence == SEQUENCE
                and len(tx.outputs) == 2 and sh32(out.script) and out.amount > PROTOCOL_FEE
                and tx.outputs[1] == TxOutput(0, Record(
                    LOCK, height.to_bytes(4, 'little') + out.script[2:34]).script)):
            # R8 commits a fixed settlement fee in the locked value.
            locked += out.amount - PROTOCOL_FEE
    return reserved, locked, movements


def _history(index, accounts, scripts, movements):
    by_tx = {}
    for account in accounts:
        for entry in account['history']:
            tid = entry['txid']
            if tid not in by_tx:
                by_tx[tid] = entry.copy()
                continue
            # Both scripts were touched, e.g. change or an order preparation.
            item = by_tx[tid]
            item['delta'] += entry['delta']
            item['to'] = None
            if item['delta'] < 0 and item['state'] in ('pending', 'confirmed'):
                other = [row[0] for row in index.q(
                    "SELECT script FROM outputs WHERE tx=? ORDER BY n", (tid,)) if row[0] not in scripts]
                if len(other) == 1:
                    item['to'] = receiver_address(other[0])
    for item in by_tx.values():
        # Show an internal principal only when the exact net debit is the fee.
        # Old externally allocated test coins are not an internal transfer.
        if item['txid'] in movements and item['fee'] and item['delta'] == -item['fee']:
            item['kind'], item['principal'] = movements[item['txid']]
        if (item['state'] in ('detached', 'unknown') and item['delta'] < 0
                and index.superseded(item['txid'])):
            item['superseded'] = True
    return sorted(by_tx.values(), key=lambda row: (
        row['state']=='pending', row['height'] or -1, row['time'] or -1, row['txid']), reverse=True)


def combined(index, reader, status, ordinary, protocol, daily):
    scripts = (ordinary, protocol)
    accounts = [index.account(script, status, reader) for script in scripts]
    held, locked, movements = _orders(index, reader, status, ordinary, protocol, daily)
    available, reserved, seen = [], [], set()
    for account in accounts:
        for coin in account['utxos']:
            point = coin['txid'], coin['vout']
            require(point not in seen)
            seen.add(point)
            (reserved if point in held else available).append(coin)
    return dict(utxos=available, available=sum(c['amount'] for c in available),
                immature=sum(a['immature'] for a in accounts),
                pending=sum(a['pending'] for a in accounts),
                history=_history(index, accounts, scripts, movements), reserved=reserved, locked=locked)
