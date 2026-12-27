"""Durable read model for isolated RC2. Only LocalIndex.sync ingests node data."""
import contextlib
import hashlib
import os
from pathlib import Path
import sqlite3
import time

from ..network import NetworkError
from ..rpc import RPCError
from ..team import TeamReader, TeamWaiting
from ..transaction import Transaction, TxInput
from .index import ProtocolIndex
from . import _undo
from ._tables import Table, Events, ByIdentity, IndexErrorLocal, dump, load

GENESIS = "514f3100cc9c337459762a37d658d8c646fadc1b9aa57a282ab6372f00f24d9e"
FORMAT = "rc2-local-2"
LEGACY = "rc2-local-1"
DDL = (
    "CREATE TABLE config (format TEXT, network TEXT, genesis TEXT, height INTEGER, tip TEXT)",
    "CREATE TABLE state (seq INTEGER PRIMARY KEY AUTOINCREMENT, n TEXT, k TEXT, v TEXT, d BLOB, UNIQUE(n,k))",
    "CREATE TABLE events (seq INTEGER PRIMARY KEY, n TEXT, v TEXT, d BLOB)",
    "CREATE INDEX by_subject ON events(n)",
    _undo.JOURNAL,
    "CREATE TABLE blocks (id TEXT PRIMARY KEY, h INTEGER, parent TEXT, body TEXT, digest BLOB)",
)
DESCRIPTORS = _undo.DESCRIPTORS


class TipChanged(NetworkError):
    """A valid node advanced while reading. Recheck the entire unfinished page."""


def anchor(client):
    if client.network != "xctest2" or client.genesis != GENESIS:
        raise NetworkError("isolated RC2 xctest2 required")
    if type(client) is not TeamReader:
        info = client.call("getnetworkinfo")
        if info.get("networkactive") is not False or info.get("connections") != 0:
            raise NetworkError("external node connections must be disabled")
    rules = client.rules()
    tip, height = rules["tip"], rules["next_height"] - 1
    if (rules.get("network") != "xctest2" or rules.get("genesis") != GENESIS
            or height < 0 or (height == 0 and tip != GENESIS)):
        raise NetworkError("unverified node history")
    return height, TxInput(tip, 0).txid


def pages(client, first, target, batch):
    if type(batch) is not int or not 1 <= batch <= 128:
        raise ValueError("batch must be 1..128")
    for i in range(first, target[0] + 1, batch):
        heights = range(i, min(i + batch, target[0] + 1))
        rows = client.get_blocks(heights)
        if len(rows) != len(heights):
            raise NetworkError("missing blocks")
        for h, row in zip(heights, rows):
            if (row["network"] != "xctest2" or row["genesis"] != GENESIS or
                    row["height"] != h or not row["transactions"]):
                raise NetworkError("foreign or incomplete block")
            if row["tip"] != target[1]:
                raise TipChanged("tip advanced")
        yield rows


class _Seen(Table):
    def add(self, digest):
        self[digest] = True


class _View(ProtocolIndex):
    """Ephemeral handle to a single SQLite transaction. Never retained on rollback."""
    def __init__(self, db, height):
        super().__init__(complete=True)
        self.db = db
        for name, value in list(vars(self).items()):
            if isinstance(value, dict) and name not in ("_siblings", "_offset", "identity_history"):
                setattr(self, name, Table(db, name))
        self.identity_history = ByIdentity(db)
        for name in ("issues", "conflicts", "resolutions"):
            setattr(self, name, Events(db, name))
        self._hashes = _Seen(db, "_hashes")
        self._tip, self._genesis, self._mode = height, GENESIS, "blocks"

    def _remember(self, did, event):
        Events(self.db, "id:" + did).append(event)

    def rewind(self, *args, **kwargs):
        # Base class tries to restore partial in-memory updates on exceptions.
        # The outer SQLite transaction owns rollback of every modified row.
        raise IndexErrorLocal("invalid block; batch rolled back")

    def _rebuild(self):
        self.replay(self._tip)

    def _repair_gaps(self, supplied):
        # The earliest affected block, including every sibling in that block,
        # precedes all dependent decisions. Keep all descriptors across rollback.
        first = None
        for txid, gaps in self.missing.items():
            if supplied.intersection(gaps):
                location = self._locations.get(txid)
                if not location or not 1 <= location[0] <= self._tip:
                    self.replay(self._tip)
                    return
                if first is None or location[0] < first:
                    first = location[0]
        if first is None:
            return
        retained = [(h, self._blocks[h]) for h in range(first, self._tip + 1)]
        if first == 1 or not _undo.rewind(self, first-1):
            self.replay(self._tip)
            return
        for h, digest in retained:
            parent, transactions = self.read_block(h, digest)
            self.apply(h, digest, transactions, parent, save=False)

    def replay(self, height):
        # Preserve all original block bodies, including detached branches.
        retained = [(h, self._blocks[h]) for h in range(1, height + 1)]
        self.db.execute("DELETE FROM state WHERE n NOT IN (?,?,?)", DESCRIPTORS)
        self.db.execute("DELETE FROM events")
        self.db.execute("DELETE FROM undo")
        self._tip = 0
        for h, digest in retained:
            parent, transactions = self.read_block(h, digest)
            self.apply(h, digest, transactions, parent, save=False)
        self._progress()

    def read_block(self, h, digest):
        row = self.db.execute("SELECT parent,body,digest FROM blocks WHERE h=? AND id=?",
                              (h, digest)).fetchone()
        if row is None or row[2] != _digest(h, digest, *row[:2]):
            raise IndexErrorLocal("missing or corrupt block")
        return row[0], tuple(Transaction.parse(bytes.fromhex(x)) for x in load(row[1]))

    def tx(self, txid):
        if txid not in self._locations:
            return None
        h, pos = self._locations[txid]
        tx = self.read_block(h, self._blocks[h])[1][pos]
        if tx.txid != txid:
            raise IndexErrorLocal("transaction mismatch")
        return tx

    def _progress(self):
        self.db.execute("UPDATE config SET height=?,tip=?", self.tip)

    def apply(self, h, digest, transactions, parent, *, save=True):
        transactions = tuple(transactions)
        cut = _undo.start(self.db)
        self.connect_block(h, digest, transactions, parent, network="xctest2")
        _undo.finish(self.db, h, digest, parent, cut)
        # Only siblings within this block can be encountered out of order.
        self._history.clear()
        self._offset.clear()
        if save:
            body = dump([tx.serialize().hex() for tx in transactions])
            checksum = _digest(h, digest, parent, body)
            self.db.execute("INSERT OR IGNORE INTO blocks VALUES(?,?,?,?,?)",
                            (digest, h, parent, body, checksum))
            if self.db.execute("SELECT digest FROM blocks WHERE id=?", (digest,)).fetchone()[0] != checksum:
                raise IndexErrorLocal("conflicting block")
        self._progress()


def _digest(height, block_hash, previous, body):
    return hashlib.sha256(f"{height}:{block_hash}:{previous}:{body}".encode()).digest()


class LocalIndex:
    """Use a private local directory. Open a separate connection per reader."""
    def __init__(self, path, *, create=False, readonly=False):
        self._readonly = readonly
        p = Path(path).absolute()
        if create:
            if readonly:
                raise ValueError("cannot create read-only")
            os.close(os.open(str(p), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        if not p.is_file() or p.is_symlink():
            raise ValueError("expected a local database file")
        self.db = sqlite3.connect(p.as_uri() + ("?mode=ro" if readonly else "?mode=rw"),
                                  uri=True, timeout=10, isolation_level=None)
        try:
            self.db.execute("PRAGMA trusted_schema=OFF")
            if create:
                self.db.execute("PRAGMA journal_mode=WAL")
                with self._atomic(True):
                    for sql in DDL:
                        self.db.execute(sql)
                    self.db.execute("INSERT INTO config VALUES(?,?,?,?,?)",
                                    (FORMAT, "xctest2", GENESIS, 0, GENESIS))
            if not readonly:
                self.db.execute("PRAGMA synchronous=FULL")
            with self.snapshot():
                pass
            if not readonly:
                _undo.prepare(self.db)
        except BaseException:
            self.close()
            raise

    def close(self):
        self.db.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    @contextlib.contextmanager
    def _atomic(self, write):
        if self.db.in_transaction:
            raise RuntimeError("use one transaction per connection")
        self.db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
        try:
            yield
            if write:
                self.db.commit()
            else:
                self.db.rollback()
        except BaseException:
            self.db.rollback()
            raise

    def _current(self):
        rows = self.db.execute("SELECT format,network,genesis,height,tip FROM config").fetchall()
        formats = (FORMAT, LEGACY) if self._readonly else (FORMAT,)
        if len(rows) != 1 or rows[0][0] not in formats or rows[0][1:3] != ("xctest2", GENESIS):
            raise IndexErrorLocal("unexpected format or network: build a fresh index")
        height, tip = rows[0][-2:]
        view = _View(self.db, height)
        if type(height) is not int or height < 0 or (height and height not in view._blocks) or view.tip[1] != tip:
            raise IndexErrorLocal("inconsistent progress")
        return view

    @contextlib.contextmanager
    def snapshot(self):
        """Stable local snapshot. Callers must check freshness before using it."""
        with self._atomic(False):
            yield self._current()

    def register_descriptors(self, *, accounts=(), grants=(), payments=()):
        with self._atomic(True):
            return self._current().register_descriptors(accounts=accounts, grants=grants,
                                                        payments=payments)

    def rebuild(self):
        """Recompute saved active blocks and rollback data. Does not attest the node tip."""
        with self._atomic(True):
            v = self._current()
            v.replay(v.tip[0])
            return v.tip

    def sync(self, client, *, batch=32):
        """Follow a pinned private node. Abort on any gap or inconsistent tip."""
        if type(batch) is not int or not 1 <= batch <= 128:
            raise ValueError("batch must be 1..128")
        target = anchor(client)
        with self._atomic(True):
            v = self._current()
            start = v.tip
            common = min(start[0], target[0])
            while common and v._blocks[common] != client.call("getblockhash", common):
                common -= 1
            if anchor(client) != target:
                raise TipChanged("tip changed before sync")
            if common < start[0]:
                if not _undo.rewind(v, common):
                    v.replay(common)
                if anchor(client) != target:
                    raise TipChanged("tip changed during local replay")
            height, previous = v.tip
        for page in pages(client, common + 1, target, batch):
            with self._atomic(True):
                v = self._current()
                if v.tip != (height, previous):
                    raise TipChanged("concurrent change, restart sync")
                for row in page:
                    height, previous = row["height"], row["block_hash"]
                    v.apply(height, previous, row["transactions"], row["previous_hash"])
                if anchor(client) != target or client.call("getblockhash", height) != previous:
                    raise TipChanged("tip changed during sync")
        with self.snapshot() as v:
            if v.tip != target or anchor(client) != target:
                raise TipChanged("stale index")
            return dict(height=height, block_hash=previous, downloaded=height-common,
                        detached=start[0]-common, missing=len(v.missing))

    def follow(self, client, *, interval=5, batch=32, stop=None):
        """Poll without signing or broadcasting. Do not skip errors or missing blocks."""
        if interval < 0.1:
            raise ValueError("interval too short")
        while stop is None or not stop.is_set():
            try:
                result = self.sync(client, batch=batch)
            except TeamWaiting:
                result = dict(status="team-not-current", current=False)
            except TipChanged:
                result = dict(status="tip-changed", current=False)
            except RPCError as exc:
                if exc.code not in ("tip-changed", -28):
                    raise
                result = dict(status="node-updating", current=False)
            except (ConnectionError, FileNotFoundError):
                # Local node shutdown removes its ephemeral cookie. Re-pin on retry.
                result = dict(status="unavailable", current=False)
            yield result
            if stop is None:
                time.sleep(interval)
            else:
                stop.wait(interval)

