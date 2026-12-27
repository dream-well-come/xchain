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


def sh32(script):
    return len(script) == 35 and script[:2] == b'\xaa\x20' and script[-1:] == b'\x87'


def tracked(script):
    return pq(script) or sh32(script)


def receiver_address(script):
    """RC2 P2PQH stores the digest itself. Encode it without a second hash."""
    if script is None or not tracked(script):
        return None
    encoded = (_encode('xctest2', 0x23, script[3:35]) if pq(script)
               else _encode('xctest2', 0x0b, script[2:34]))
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
CREATE TABLE IF NOT EXISTS detached_inputs(
  tx TEXT, prev TEXT, n INTEGER, PRIMARY KEY(tx,prev,n));
CREATE TABLE IF NOT EXISTS effects(
  script BLOB, tx TEXT, delta INTEGER NOT NULL, PRIMARY KEY(script,tx));
CREATE INDEX IF NOT EXISTS effect_tx ON effects(tx);
CREATE TABLE IF NOT EXISTS submissions(id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS index_features(name TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS reservations(
  tx TEXT, prev TEXT, n INTEGER, PRIMARY KEY(prev,n));
CREATE TABLE IF NOT EXISTS lock_attempts(
  tx TEXT PRIMARY KEY, expiry INTEGER NOT NULL, binding BLOB NOT NULL,
  admitted INTEGER NOT NULL DEFAULT 0, spent INTEGER NOT NULL DEFAULT 0,
  replaces TEXT UNIQUE);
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
            # Older indexes discarded script-hash outputs. Never show a
            # partial account balance from such a database.
            if not self.q("SELECT 1 FROM txs LIMIT 1").fetchone():
                self.q("INSERT OR IGNORE INTO index_features VALUES('sh32')")
            self.supports_sh32 = bool(self.q(
                "SELECT 1 FROM index_features WHERE name='sh32'").fetchone())

    def bind_scope(self, isolated):
        """Lab and team share a genesis but must never share reservations."""
        scope = 'scope:lab' if isolated else 'scope:team'
        with self.db:
            rows = self.q("SELECT name FROM index_features WHERE name LIKE 'scope:%'").fetchall()
            if rows:
                require([row[0] for row in rows] == [scope])
            else:
                require(not isolated or not self.q("SELECT 1 FROM txs LIMIT 1").fetchone())
                self.q("INSERT INTO index_features VALUES(?)", (scope,))

    def block(self, height):
        row = self.q("SELECT hash FROM blocks WHERE h=?", (height,)).fetchone()
        return row[0] if row else None

    def _drop(self, state, after=-1):
        # SQL identifiers are fixed here, never supplied by the client.
        rows = self.q("SELECT id FROM txs WHERE state=? AND coalesce(h,0)>?",
                      (state, after)).fetchall()
        if not rows:
            return
        # Preserve spent outpoints before removing the orphan's active effects.
        # No signatures or transaction bytes are needed for a future conflict.
        self.db.executemany("""
            INSERT OR IGNORE INTO detached_inputs(tx,prev,n)
            SELECT tx,prev,n FROM spends WHERE tx=?
        """, rows)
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
                                ((tid, n, o.amount, o.script if tracked(o.script) else None)
                                 for n, o in enumerate(tx.outputs)))
            transfers.append((tid, tx, h, stamp, reward))
        for tid, tx, h, stamp, reward in transfers:
            changes = defaultdict(int)
            total = 0
            for output in tx.outputs:
                if tracked(output.script):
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
        # A subsequent independent observation can resolve a lost RPC reply.
        # Never forget a possible settlement on rollback: a disclosed secret
        # cannot be withdrawn even if the lock itself later disappears.
        self.q("""UPDATE lock_attempts SET admitted=1 WHERE admitted=0
                  AND EXISTS (SELECT 1 FROM txs WHERE id=lock_attempts.tx
                              AND state IN ('pending','confirmed'))""")
        self.q("""UPDATE lock_attempts SET spent=1 WHERE spent=0
                  AND EXISTS (SELECT 1 FROM spends WHERE prev=lock_attempts.tx AND n=0)""")
        return set(pool)

    def lookup(self, tid, height):
        row = self.q("SELECT state,h FROM txs WHERE id=?", (tid,)).fetchone()
        state, at = tuple(row) if row else ("unknown", None)
        return dict(txid=tid, state=state, height=at, confirmations=height-at+1 if at else 0)

    def superseded(self, tid):
        # Old databases may have discarded an input but retained the original
        # reservation or its atomic lock replacement chain. In all cases the
        # different spender must be confirmed on the current branch. A pending
        # or expired alternative alone can never release the suspension.
        return self.q("""
            WITH RECURSIVE attempts(tx) AS (
              VALUES(?) UNION
              SELECT l.tx FROM lock_attempts l JOIN attempts a ON l.replaces=a.tx
            ), inputs(prev,n) AS (
              SELECT prev,n FROM detached_inputs WHERE tx=?
              UNION SELECT r.prev,r.n FROM reservations r JOIN attempts a ON a.tx=r.tx
            )
            SELECT 1 FROM inputs i JOIN spends s ON s.prev=i.prev AND s.n=i.n
            JOIN txs t ON t.id=s.tx JOIN blocks b ON b.h=t.h
            WHERE s.tx<>? AND t.state='confirmed' LIMIT 1
        """, (tid, tid, tid)).fetchone() is not None

    def submitted(self, tid):
        return self.q("SELECT 1 FROM submissions WHERE id=?", (tid,)).fetchone() is not None

    def reserve(self, tx, *, lock_binding=None, replaces=None):
        # Persist before send, including in the face of an ambiguous RPC timeout.
        with self.db:
            self.q("INSERT INTO submissions VALUES(?)", (tx.txid,))
            if lock_binding is not None:
                require(len(tx.inputs) == 1 and tx.inputs[0].vout == 0 and tx.expiry > 0
                        and isinstance(lock_binding, bytes) and len(lock_binding) == 32)
                self.q("INSERT INTO lock_attempts(tx,expiry,binding,replaces) VALUES(?,?,?,?)",
                       (tx.txid, tx.expiry, lock_binding, replaces))
            if replaces is None:
                for item in tx.inputs:
                    point = (item.txid, item.vout)
                    old = self.reservation(*point)
                    if old is None:
                        self.q("INSERT INTO reservations VALUES(?,?,?)", (tx.txid, *point))
                    else:
                        # Keep the original input as audit evidence even if an
                        # earlier RPC interruption predated local observation.
                        require(lock_binding is None and self._reusable(old, *point))
                        self.q("INSERT OR IGNORE INTO detached_inputs VALUES(?,?,?)",
                               (old['tx'], *point))
                        changed = self.q("UPDATE reservations SET tx=? WHERE prev=? AND n=? AND tx=?",
                                         (tx.txid, *point, old['tx']))
                        require(changed.rowcount == 1)
            else:
                # Atomic compare-and-swap. Never make the input generally
                # available. No reservation changes on check or preflight.
                require(lock_binding is not None)
                changed = self.q("""UPDATE reservations SET tx=? WHERE prev=? AND n=0 AND tx=?
                                    AND EXISTS (SELECT 1 FROM lock_attempts WHERE tx=?
                                                AND admitted=1 AND spent=0 AND expiry<?)""",
                                 (tx.txid, tx.inputs[0].txid, replaces, replaces, tx.expiry))
                require(changed.rowcount == 1)

    def acknowledge_lock(self, tid):
        with self.db:
            require(self.q("UPDATE lock_attempts SET admitted=1 WHERE tx=?", (tid,)).rowcount == 1)

    def reservation(self, prev, n):
        # Missing metadata (ordinary submissions and old databases) is never
        # evidence of an expired protocol lock.
        return self.q("""SELECT r.tx,a.expiry,a.binding,a.admitted,a.spent
                         FROM reservations r LEFT JOIN lock_attempts a ON a.tx=r.tx
                         WHERE r.prev=? AND r.n=?""", (prev, n)).fetchone()

    def _reusable(self, prior, prev, n):
        # A confirmed conflict on A also invalidates A+B. B is reusable only
        # while it remains unspent on this exact branch and mempool snapshot.
        # Lock reservations always follow the separate binding/expiry guard.
        return (prior['expiry'] is None
                and not self.q("SELECT 1 FROM spends WHERE prev=? AND n=?", (prev, n)).fetchone()
                and self.superseded(prior['tx']))

    def reserved(self, prev, n):
        prior = self.reservation(prev, n)
        return prior is not None and not self._reusable(prior, prev, n)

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
            SELECT o.tx,o.n,o.amount,t.h,t.reward,t.state,r.tx AS held FROM outputs o
            JOIN txs t ON t.id=o.tx
            LEFT JOIN spends s ON s.prev=o.tx AND s.n=o.n
            LEFT JOIN reservations r ON r.prev=o.tx AND r.n=o.n
            WHERE o.script=? AND s.tx IS NULL
            ORDER BY o.amount DESC,o.tx,o.n
        """, (script,)).fetchall()
        rows = [r for r in rows if r['held'] is None or not self.reserved(r['tx'], r['n'])]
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

