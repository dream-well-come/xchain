"""Private on-disk representation of the public RC2 index. No executable objects."""
import json
import hashlib
from collections.abc import MutableMapping, Mapping
from dataclasses import fields

from ..transaction import TxOutput
from .account import Account
from .grant import Grant
from .payment import Payment
from .common import Coin
from .records import Record
from .index import Identity, Authorization


class IndexErrorLocal(ValueError):
    """Invalid local history. Preserve it and rebuild into a fresh database."""


_TYPES = {t.__name__: t for t in (Account, Grant, Payment, Coin, TxOutput,
                                   Record, Identity, Authorization)}


def pack(value):
    if isinstance(value, bytes):
        return {"$b": value.hex()}
    if isinstance(value, tuple):
        return {"$t": [pack(x) for x in value]}
    if isinstance(value, list):
        return [pack(x) for x in value]
    if isinstance(value, dict):
        if any(type(k) is not str or k.startswith("$") for k in value):
            raise ValueError("non-public dictionary keys")
        return {k: pack(v) for k, v in value.items()}
    if value is None or type(value) in (int, str, bool):
        return value
    name = type(value).__name__
    if _TYPES.get(name) is not type(value):
        raise TypeError("unsupported index value")
    return {"$type": name, "fields": [pack(getattr(value, f.name)) for f in fields(value)]}


def _unpack(obj):
    if set(obj) == {"$b"}:
        return bytes.fromhex(obj["$b"])
    if set(obj) == {"$t"}:
        return tuple(obj["$t"])
    if set(obj) == {"$type", "fields"} and obj["$type"] in _TYPES:
        return _TYPES[obj["$type"]](*obj["fields"])
    if any(k.startswith("$") for k in obj):
        raise IndexErrorLocal("invalid index value")
    return obj


def dump(value):
    return json.dumps(pack(value), separators=(",", ":"), sort_keys=True)


def load(raw):
    return json.loads(raw, object_hook=_unpack)


def checksum(name, key, raw):
    return hashlib.sha256((name + "\0" + key + "\0" + raw).encode()).digest()


def checked(name, key, value, digest):
    if checksum(name, key, value) != digest:
        raise IndexErrorLocal("damaged local row: rebuild into a new database")
    return load(value)


def _writing(db):
    if not db.in_transaction:
        raise IndexErrorLocal("closed snapshot")


class Table(MutableMapping):
    """Materialized rows. Read-modify-write must assign the changed value back."""
    def __init__(self, db, name):
        self.db, self.name = db, name

    def __getitem__(self, key):
        k = dump(key)
        row = self.db.execute("SELECT v,d FROM state WHERE n=? AND k=?", (self.name, k)).fetchone()
        if row is None:
            raise KeyError(key)
        return checked(self.name, k, *row)

    def __setitem__(self, key, value):
        _writing(self.db)
        k, v = dump(key), dump(value)
        self.db.execute("INSERT OR REPLACE INTO state(n,k,v,d) VALUES(?,?,?,?)",
                        (self.name, k, v, checksum(self.name, k, v)))

    def __delitem__(self, key):
        _writing(self.db)
        if not self.db.execute("DELETE FROM state WHERE n=? AND k=?", (self.name, dump(key))).rowcount:
            raise KeyError(key)

    def __iter__(self):
        for k, in self.db.execute("SELECT k FROM state WHERE n=? ORDER BY rowid", (self.name,)):
            yield load(k)

    def items(self):
        for k, v, d in self.db.execute("SELECT k,v,d FROM state WHERE n=? ORDER BY rowid", (self.name,)):
            yield load(k), checked(self.name, k, v, d)

    def values(self):
        return (v for _, v in self.items())

    def __len__(self):
        return self.db.execute("SELECT count(*) FROM state WHERE n=?", (self.name,)).fetchone()[0]


class Events:
    def __init__(self, db, name):
        self.db, self.name = db, name

    def append(self, event):
        _writing(self.db)
        v = dump(event)
        self.db.execute("INSERT INTO events(n,v,d) VALUES(?,?,?)",
                        (self.name, v, checksum("event", self.name, v)))

    def __iter__(self):
        for v, d in self.db.execute("SELECT v,d FROM events WHERE n=? ORDER BY rowid", (self.name,)):
            yield checked("event", self.name, v, d)


class ByIdentity(Mapping):
    def __init__(self, db):
        self.db = db

    def __getitem__(self, did):
        value = list(Events(self.db, "id:" + did))
        if not value:
            raise KeyError(did)
        return value

    def __iter__(self):
        for name, in self.db.execute("SELECT DISTINCT n FROM events WHERE n LIKE 'id:%'"):
            yield name[3:]

    def __len__(self):
        return self.db.execute("SELECT count(DISTINCT n) FROM events WHERE n LIKE 'id:%'").fetchone()[0]

