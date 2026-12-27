"""Compact application envelopes. Nodes validate the enclosing transaction."""
from dataclasses import dataclass
from typing import Optional
from ..script import OP_RETURN, push, sha256

MAGIC = b"XCAI"
VERSION = 1
MAX_RECORD = 220
IDENTITY, AUTHORIZE, REVOKE, ACCOUNT = 1, 2, 3, 12
# Generic data and payment notices are separate from the 13 application examples.
DATA, LOCK, PAID = 32, 33, 34


def integer(n, low, high, label):
    if type(n) is not int or not low <= n <= high:
        raise ValueError(label)
    return n


def fixed(value, size, label):
    if not isinstance(value, bytes) or len(value) != size:
        raise ValueError(label)
    return bytes(value)


def header(kind):
    return MAGIC + bytes((VERSION, integer(kind, 1, 255, "record kind"), 0))


@dataclass(frozen=True)
class Reference:
    txid: str
    index: int

    def __post_init__(self):
        if not isinstance(self.txid, str) or len(self.txid) != 64 or self.txid != self.txid.lower():
            raise ValueError("txid must be lowercase hexadecimal")
        fixed(bytes.fromhex(self.txid), 32, "txid")
        integer(self.index, 0, 65535, "reference index")

    def encode(self):
        return bytes.fromhex(self.txid)[::-1] + self.index.to_bytes(2, "little")

    @classmethod
    def decode(cls, raw):
        fixed(raw, 34, "reference")
        return cls(raw[:32][::-1].hex(), int.from_bytes(raw[32:], "little"))


@dataclass(frozen=True)
class Record:
    kind: int
    body: bytes

    def __post_init__(self):
        header(self.kind)
        if not isinstance(self.body, bytes) or len(self.body) > MAX_RECORD - 7:
            raise ValueError("invalid record body")
        sizes = {IDENTITY: 65, AUTHORIZE: 96, REVOKE: 66, ACCOUNT: 65, LOCK: 36, PAID: 66}
        if self.kind in sizes and len(self.body) != sizes[self.kind]:
            raise ValueError("incorrect payload length")
        if self.kind == IDENTITY and self.body[0] != 1:
            raise ValueError("credential version")
        if self.kind == ACCOUNT and self.body[32] not in (1, 2, 3, 4):
            raise ValueError("account transition")
        if self.kind == DATA and (len(self.body) not in (33, 67) or self.body[0] != int(len(self.body) == 67)):
            raise ValueError("data link")

    def encode(self):
        return header(self.kind) + self.body

    @property
    def script(self):
        return bytes([OP_RETURN]) + push(self.encode())

    @classmethod
    def decode(cls, raw):
        if not isinstance(raw, bytes) or len(raw) < 7 or raw[:7] != header(raw[5]):
            raise ValueError("not a canonical XCAI v1 envelope")
        return cls(raw[5], raw[7:])

    @classmethod
    def parse(cls, script):
        if not isinstance(script, bytes) or len(script) < 9 or script[0] != OP_RETURN:
            raise ValueError("not a record output")
        raw = script[3:] if script[1] == 76 else script[2:]
        record = cls.decode(raw)
        if script != record.script:
            raise ValueError("non-canonical record push")
        return record

    @classmethod
    def data(cls, content: bytes, parent: Optional[Reference] = None):
        if not isinstance(content, bytes):
            raise ValueError("data must be bytes")
        return cls.data_hash(sha256(content), parent)

    @classmethod
    def data_hash(cls, digest32: bytes, parent: Optional[Reference] = None):
        """Use a precomputed SHA-256 digest as-is. The caller identifies its source."""
        digest = fixed(digest32, 32, "expected a 32-byte SHA-256 digest")
        if parent is not None and not isinstance(parent, Reference):
            raise ValueError("expected a Reference")
        return cls(DATA, bytes([int(parent is not None)]) + digest +
                   (parent.encode() if parent is not None else b""))

    @property
    def parent(self):
        if self.kind not in (DATA, PAID, REVOKE):
            return None
        if self.kind == DATA:
            return Reference.decode(self.body[33:]) if self.body[0] else None
        return Reference.decode(self.body[:34])

    def matches(self, content):
        return self.kind == DATA and self.body[1:33] == sha256(content)
