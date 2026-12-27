"""Native-coin xChain transactions. Amounts are integer base units."""
from dataclasses import dataclass, replace
from io import BytesIO
import re
from struct import pack, unpack

from .script import CScript, hash256, p2pqh, p2sh32

COIN = 100_000_000
MAX_MONEY = 21_000_000 * COIN  # Per-transaction MoneyRange, not a supply figure.
TX_EXPIRY_VERSION = 0x58430001
FINAL = 0xffffffff
ALL_FORKID = 0x41


def _uint(value, maximum=FINAL):
    if type(value) is not int or not 0 <= value <= maximum:
        raise ValueError("integer outside allowed range")
    return value


def _u32(value):
    return pack('<I', value)


def compact(value):
    _uint(value, 0xffffffffffffffff)
    if value < 253:
        return bytes([value])
    if value <= 65535:
        return b'\xfd' + pack('<H', value)
    if value <= FINAL:
        return b'\xfe' + _u32(value)
    return b'\xff' + pack('<Q', value)


def _blob(raw):
    return compact(len(raw)) + raw


def _check_script(raw):
    if not isinstance(raw, bytes):
        raise TypeError("script must be bytes")


@dataclass(frozen=True)
class TxInput:
    txid: str
    vout: int
    script: bytes = b''
    sequence: int = FINAL

    def __post_init__(self):
        if not isinstance(self.txid, str) or not re.fullmatch(r'[0-9a-fA-F]{64}', self.txid):
            raise ValueError("invalid txid")
        object.__setattr__(self, 'txid', self.txid.lower())
        _uint(self.vout)
        _uint(self.sequence)
        _check_script(self.script)

    def outpoint(self):
        return bytes.fromhex(self.txid)[::-1] + _u32(self.vout)

    def serialize(self):
        return self.outpoint() + _blob(self.script) + _u32(self.sequence)


@dataclass(frozen=True)
class TxOutput:
    amount: int
    script: bytes

    def __post_init__(self):
        _uint(self.amount, MAX_MONEY)
        _check_script(self.script)
        if self.script.startswith(b'\xef'):
            raise ValueError("this SDK supports native coin outputs only")
        if self.amount and self.script.startswith(b'\x6a'):
            raise ValueError("cannot pay value to a data-only output")

    def serialize(self):
        return pack('<q', self.amount) + _blob(self.script)


@dataclass(frozen=True)
class Transaction:
    inputs: tuple
    outputs: tuple
    locktime: int = 0
    expiry: int = 0
    version: int = 0

    def __post_init__(self):
        object.__setattr__(self, 'inputs', tuple(self.inputs))
        object.__setattr__(self, 'outputs', tuple(self.outputs))
        if not self.inputs or not all(isinstance(t, TxInput) for t in self.inputs):
            raise ValueError("at least one TxInput required")
        if len({i.outpoint() for i in self.inputs}) != len(self.inputs):
            raise ValueError("duplicate input")
        if not self.outputs or not all(isinstance(t, TxOutput) for t in self.outputs):
            raise ValueError("at least one TxOutput required")
        _uint(sum(o.amount for o in self.outputs), MAX_MONEY)
        _uint(self.locktime)
        _uint(self.expiry)
        _uint(self.version)
        if not self.version:
            object.__setattr__(self, 'version', TX_EXPIRY_VERSION if self.expiry else 2)
        if self.version not in (1, 2, TX_EXPIRY_VERSION):
            raise ValueError("unsupported transaction version")
        if self.expiry and self.version != TX_EXPIRY_VERSION:
            raise ValueError("expiry requires the extended version")
        if (0 < self.expiry <= self.locktime < 500_000_000
                and any(i.sequence != FINAL for i in self.inputs)):
            raise ValueError("empty height interval")

    def _tail(self):
        return _u32(self.locktime) + (_u32(self.expiry) if self.version == TX_EXPIRY_VERSION else b'')

    def serialize(self):
        return (_u32(self.version) + compact(len(self.inputs)) +
                b''.join(i.serialize() for i in self.inputs) + compact(len(self.outputs)) +
                b''.join(o.serialize() for o in self.outputs) + self._tail())

    @property
    def txid(self):
        return hash256(self.serialize())[::-1].hex()

    def with_script(self, index, script):
        _uint(index, len(self.inputs) - 1)
        items = list(self.inputs)
        items[index] = replace(items[index], script=script)
        return replace(self, inputs=items)

    def fee(self, prevouts):
        spent = tuple(prevouts)
        if len(spent) != len(self.inputs) or not all(isinstance(o, TxOutput) for o in spent):
            raise ValueError("supply one previous output for each input, in order")
        total = _uint(sum(o.amount for o in spent), MAX_MONEY)
        return _uint(total - sum(o.amount for o in self.outputs), MAX_MONEY)

    def sighash(self, index, prevout, script_code=None):
        """Compute the native coin ALL | FORKID digest, with optional P2SH32 redeem script."""
        item = self.inputs[_uint(index, len(self.inputs) - 1)]
        if not isinstance(prevout, TxOutput):
            raise TypeError("expected TxOutput")
        if script_code is None:
            script_code = prevout.script
        elif script_code != prevout.script and p2sh32(script_code) != prevout.script:
            raise ValueError("redeem script does not match previous output")
        return hash256(b''.join((
            _u32(self.version),
            hash256(b''.join(i.outpoint() for i in self.inputs)),
            hash256(b''.join(_u32(i.sequence) for i in self.inputs)),
            item.outpoint(), _blob(script_code), pack('<q', prevout.amount),
            _u32(item.sequence), hash256(b''.join(o.serialize() for o in self.outputs)),
            self._tail(), _u32(ALL_FORKID)
        )))

    def sign(self, index, prevout, key, network='xctest2'):
        """Sign one P2PQH input using a local signer. Does not submit to a node."""
        from .crypto import checked_sign
        pub = key.pubkey
        if p2pqh(pub) != prevout.script:
            raise ValueError("signer does not control previous output")
        digest = self.sighash(index, prevout)
        signature = checked_sign(key, digest, network, pubkey=pub)
        return self.with_script(index, CScript([signature, pub]))

    @classmethod
    def parse(cls, raw):
        """Decode supported native payments and reject trailing or noncanonical data."""
        if not isinstance(raw, bytes):
            raise TypeError("raw transaction bytes required")
        stream = BytesIO(raw)

        def read(n):
            if n > len(raw) - stream.tell():
                raise ValueError("truncated transaction")
            return stream.read(n)

        def number(n=4):
            return int.from_bytes(read(n), 'little')

        def count():
            prefix = number(1)
            if prefix < 253:
                return prefix
            encoded = read(1 << (prefix-252))
            value = int.from_bytes(encoded, 'little')
            if compact(value) != bytes([prefix]) + encoded:
                raise ValueError("noncanonical compact integer")
            return value

        version = number()
        inputs = [TxInput(read(32)[::-1].hex(), number(), read(count()), number()) for _ in range(count())]
        outputs = [TxOutput(unpack('<q', read(8))[0], read(count())) for _ in range(count())]
        locktime = number()
        expiry = number() if version == TX_EXPIRY_VERSION else 0
        if stream.tell() != len(raw) or not version:
            raise ValueError("trailing data or invalid version")
        return cls(inputs, outputs, locktime, expiry, version)
