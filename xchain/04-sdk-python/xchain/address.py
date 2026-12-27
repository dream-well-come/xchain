"""CashAddr for ML-DSA-44 and 32-byte script hashes on xChain."""
from .network import get_network
from .script import p2pqh, p2sh32

_ALPHABET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
_GENERATORS = (0x98f2bc8e61, 0x79b76d99e2, 0xf33e5fb3c4, 0xae2eabe2a8, 0x1e4f43e470)
_PQ, _SH = (4 << 3) | 3, (1 << 3) | 3


def _checksum(prefix, data):
    acc = 1
    for digit in [ord(c) & 31 for c in prefix] + [0] + data:
        carry = acc >> 35
        acc = ((acc & 0x07ffffffff) << 5) ^ digit
        for i, g in enumerate(_GENERATORS):
            if carry & (1 << i):
                acc ^= g
    return acc ^ 1


def _encode(network, code, digest):
    prefix = get_network(network).prefix
    # 33 bytes -> 53 five-bit symbols with one zero bit of padding.
    raw = int.from_bytes(bytes([code]) + digest, 'big') << 1
    data = [(raw >> bit) & 31 for bit in range(260, -1, -5)]
    checksum = _checksum(prefix, data + [0] * 8)
    data.extend((checksum >> bit) & 31 for bit in range(35, -1, -5))
    return prefix + ':' + ''.join(_ALPHABET[b] for b in data)


def address(pubkey: bytes, network='xctest2') -> str:
    return _encode(network, _PQ, p2pqh(pubkey)[3:35])


def script_address(redeem: bytes, network='xctest2') -> str:
    return _encode(network, _SH, p2sh32(redeem)[2:34])


def address_script(addr: str, network='xctest2') -> bytes:
    """Decode a prefixed address to its exact locking script."""
    if not isinstance(addr, str) or not addr.isascii() or (not addr.islower() and not addr.isupper()):
        raise ValueError("invalid address or mixed case")
    prefix, _, encoded = addr.lower().partition(':')
    if prefix != get_network(network).prefix or len(encoded) != 61:
        raise ValueError("wrong network or invalid address length")
    digits = [_ALPHABET.index(c) for c in encoded]
    if _checksum(prefix, digits) or digits[-9] & 1:
        raise ValueError("invalid checksum or padding")
    packed = sum(v << (260 - i*5) for i, v in enumerate(digits[:-8]))
    data = (packed >> 1).to_bytes(33, 'big')
    if data[0] == _PQ:
        return b'\x76\xa8\x20' + data[1:] + b'\x88\xbd'
    if data[0] == _SH:
        return b'\xaa\x20' + data[1:] + b'\x87'
    raise ValueError("unsupported address type")
