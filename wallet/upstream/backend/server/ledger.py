"""Independent native-coin index for a single xctest2 full node, no wallet data."""
from __future__ import annotations

from collections import defaultdict
from decimal import Decimal
import sqlite3

from xchain import COIN, Transaction, TxOutput, address_script
from xchain.address import _encode
from xchain.team import GENESIS

MAX_SAFE = 2**53 - 1
MATURITY = 100


def require(ok):
    if not ok:
        raise RuntimeError("inconsistent index or node view")


def units(number):
    require(type(number) in (Decimal, int))
    value = number * COIN
    require(0 <= value <= MAX_SAFE and int(value) == value)
    return int(value)


def pq(script):
    return len(script) == 37 and script[:3] == b'\x76\xa8\x20' and script[-2:] == b'\x88\xbd'


def receiver_address(script):
    """RC2 P2PQH stores the digest itself. Encode it without a second hash."""
    if script is None or not pq(script):
        return None
    encoded = _encode('xctest2', 0x23, script[3:35])
    return encoded if address_script(encoded, 'xctest2') == script else None


def verified_output(row, tip):
    require(row['bestblock'] == tip and row.get('tokenData') is None)
    require(type(row['coinbase']) is bool and type(row['confirmations']) is int)
    return TxOutput(units(row['value']), bytes.fromhex(row['scriptPubKey']['hex']))


# One active owner of each outpoint, independent of transaction order within a
# block. Keep orphaned effects only for showing a previously observed transfer.
SCHEMA = """
CREATE TABLE IF NOT EXISTS blocks(h INTEGER PRIMARY KEY, hash TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS txs(
  id TEXT PRIMARY KEY, h INTEGER, stamp INTEGER, reward INTEGER NOT NULL,
  fee INTEGER, state TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS state_height ON txs(state,h);
CREATE TABLE IF NOT EXISTS outputs(
  tx TEXT, n INTEGER, amount INTEGER NOT NULL, script BLOB, PRIMARY KEY(tx,n));
CREATE INDEX IF NOT EXISTS by_script ON outputs(script);
CREATE TABLE IF NOT EXISTS spends(
  tx TEXT, prev TEXT, n INTEGER, PRIMARY KEY(prev,n));
CREATE INDEX IF NOT EXISTS by_spender ON spends(tx);
CREATE TABLE IF NOT EXISTS effects(
  script BLOB, tx TEXT, delta INTEGER NOT NULL, PRIMARY KEY(script,tx));
CREATE INDEX IF NOT EXISTS effect_tx ON effects(tx);
CREATE TABLE IF NOT EXISTS submissions(id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS reservations(
  tx TEXT, prev TEXT, n INTEGER, PRIMARY KEY(prev,n));
"""


class Index:
    def __init__(self, path):
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.q = self.db.execute
        self.db.executescript(SCHEMA)
        with self.db:
            self.q("INSERT OR IGNORE INTO blocks VALUES(0,?)", (GENESIS,))
            require(self.block(0) == GENESIS)

    def block(self, height):
        row = self.q("SELECT hash FROM blocks WHERE h=?", (height,)).fetchone()
        return row[0] if row else None

    def _drop(self, state, after=-1):
        # SQL identifiers are fixed here, never supplied by the client.
        rows = self.q("SELECT id FROM txs WHERE state=? AND coalesce(h,0)>?",
                      (state, after)).fetchall()
        if not rows:
            return
        self.db.executemany("DELETE FROM outputs WHERE tx=?", rows)
        self.db.executemany("DELETE FROM spends WHERE tx=?", rows)
        lost = "detached" if state == "confirmed" else "unknown"
        self.db.executemany("UPDATE txs SET h=NULL,state=? WHERE id=?",
                            ((lost, row[0]) for row in rows))

    def _add(self, transactions):
        # CTOR can place a child before its parent. Materialize the complete
        # batch of outputs first, and only then evaluate each input.
        transfers = []
        for tx, h, stamp, reward in transactions:
            tid = tx.txid
            old = self.q("SELECT state FROM txs WHERE id=?", (tid,)).fetchone()
            require(old is None or old[0] in ('detached', 'unknown'))
            self.q("DELETE FROM effects WHERE tx=?", (tid,))
            self.db.executemany("INSERT INTO outputs VALUES(?,?,?,?)",
                                ((tid, n, o.amount, o.script if pq(o.script) else None)
                                 for n, o in enumerate(tx.outputs)))
            transfers.append((tid, tx, h, stamp, reward))
        for tid, tx, h, stamp, reward in transfers:
            changes = defaultdict(int)
            total = 0
            for output in tx.outputs:
                if pq(output.script):
                    changes[output.script] += output.amount
            if not reward:
                for item in tx.inputs:
                    ref = (item.txid, item.vout)
                    prev = self.q("SELECT amount,script FROM outputs WHERE tx=? AND n=?", ref).fetchone()
                    require(prev is not None)
                    total += prev["amount"]
                    if prev["script"] is not None:
                        changes[prev["script"]] -= prev["amount"]
                    self.q("INSERT INTO spends VALUES(?,?,?)", (tid, *ref))
            fee = None if reward else total - sum(o.amount for o in tx.outputs)
            require(fee is None or 0 <= fee <= MAX_SAFE)
            self.q("INSERT OR REPLACE INTO txs VALUES(?,?,?,?,?,?)",
                   (tid, h, stamp, int(reward), fee, 'confirmed' if h else 'pending'))
            self.db.executemany("INSERT INTO effects VALUES(?,?,?)",
                                ((script, tid, delta) for script, delta in changes.items()))

    def sync(self, reader, client, status):
        """Run in the caller's SQL transaction. Discard all work on a tip race."""
        top = status['height']
        height = self.q("SELECT max(h) FROM blocks").fetchone()[0]
        common = min(height, top)
        while common > 0 and reader.call('getblockhash', common) != self.block(common):
            common -= 1
        pool = client.call('getrawmempool', True)
        require(isinstance(pool, dict))
        previous = set(row[0] for row in self.q("SELECT id FROM txs WHERE state='pending'"))
        if common == top == height and previous == set(pool):
            return previous
        self._drop('pending')
        if common != height:
            self._drop('confirmed', common)
            self.q("DELETE FROM blocks WHERE h>?", (common,))
        parent = self.block(common)
        view = ('xctest2', GENESIS, status['tip'], top + 1)
        for start in range(common + 1, top + 1, 128):
            blocks = reader.get_blocks(range(start, min(top + 1, start + 128)))
            # The SDK validates hashes and transaction bytes but omits timestamps.
            _, meta = reader._read_many('getblock', [(b['block_hash'], 1) for b in blocks], view)
            for block, raw in zip(blocks, meta, strict=True):
                require(block['previous_hash'] == parent and block['tip'] == status['tip'])
                parent, h = block['block_hash'], block['height']
                require(raw['hash'] == parent and raw['height'] == h)
                self.q("INSERT INTO blocks VALUES(?,?)", (h, parent))
                self._add((tx, h, raw["time"], i == 0)
                          for i, tx in enumerate(block['transactions']))
        require(parent == status['tip'])
        if pool:
            _, raw_txs = reader._read_many('getrawtransaction', [(k, False) for k in pool], view)
            pending = []
            for tid, raw in zip(pool, raw_txs, strict=True):
                tx = Transaction.parse(bytes.fromhex(raw))
                require(tx.txid == tid)
                pending.append((tx, None, pool[tid].get("time"), False))
            self._add(pending)
        return set(pool)

    def lookup(self, tid, height):
        row = self.q("SELECT state,h FROM txs WHERE id=?", (tid,)).fetchone()
        state, at = tuple(row) if row else ("unknown", None)
        return dict(txid=tid, state=state, height=at, confirmations=height-at+1 if at else 0)

    def submitted(self, tid):
        return self.q("SELECT 1 FROM submissions WHERE id=?", (tid,)).fetchone() is not None

    def reserve(self, tx):
        # Persist before send, including in the face of an ambiguous RPC timeout.
        with self.db:
            self.q("INSERT INTO submissions VALUES(?)", (tx.txid,))
            self.db.executemany("INSERT INTO reservations VALUES(?,?,?)",
                                ((tx.txid, v.txid, v.vout) for v in tx.inputs))

    def reserved(self, prev, n):
        return self.q("SELECT 1 FROM reservations WHERE prev=? AND n=?", (prev, n)).fetchone() is not None

    def _recipient(self, script, row):
        if row['delta'] > 0:
            return receiver_address(script)
        if row['delta'] == 0 or row['state'] not in ('confirmed', 'pending'):
            return None
        # A mixed-input transaction, an unsupported destination or multiple
        # payees cannot reliably be summarized by a single recipient.
        inputs = self.q("""
            SELECT o.script FROM spends s LEFT JOIN outputs o ON o.tx=s.prev AND o.n=s.n
            WHERE s.tx=?
        """, (row['id'],))
        if {item[0] for item in inputs} != {script}:
            return None
        outputs = self.q("SELECT script FROM outputs WHERE tx=? ORDER BY n", (row['id'],))
        other = [item[0] for item in outputs if item[0] != script]
        return receiver_address(other[0]) if len(set(other)) == 1 else None

    def account(self, script, status, reader):
        rows = self.q("""
            SELECT o.tx,o.n,o.amount,t.h,t.reward,t.state FROM outputs o
            JOIN txs t ON t.id=o.tx
            LEFT JOIN spends s ON s.prev=o.tx AND s.n=o.n
            LEFT JOIN reservations r ON r.prev=o.tx AND r.n=o.n
            WHERE o.script=? AND s.tx IS NULL AND r.tx IS NULL
            ORDER BY o.amount DESC,o.tx,o.n
        """, (script,)).fetchall()
        view = ('xctest2', GENESIS, status['tip'], status['height'] + 1)
        _, checks = reader._read_many('gettxout', [(r['tx'], r['n'], True) for r in rows], view)
        available = immature = pending = 0
        utxos = []
        for row, check in zip(rows, checks, strict=True):
            require(check is not None)
            out = verified_output(check, status['tip'])
            conf = status['height'] - row['h'] + 1 if row['h'] else 0
            require(out == TxOutput(row['amount'], script) and check['confirmations'] == conf
                    and check['coinbase'] == bool(row['reward']))
            if row['state'] == 'pending':
                pending += out.amount
            elif row['reward'] and conf < MATURITY:
                immature += out.amount
            else:
                available += out.amount
                utxos.append(dict(txid=row['tx'], vout=row['n'], amount=out.amount, script=script.hex()))
        history = []
        for row in self.q("""
            SELECT t.*,e.delta FROM effects e JOIN txs t ON t.id=e.tx
            WHERE e.script=? ORDER BY (state='pending') DESC,coalesce(t.h,-1) DESC,
            stamp DESC,t.rowid DESC
        """, (script,)):
            history.append(dict(txid=row['id'], state=row['state'], height=row['h'],
                                confirmations=status['height']-row['h']+1 if row['h'] else 0,
                                delta=row['delta'], time=row['stamp'], fee=row['fee'],
                                to=self._recipient(script, row)))
        return dict(available=available, immature=immature, pending=pending,
                    utxos=utxos, history=history)

