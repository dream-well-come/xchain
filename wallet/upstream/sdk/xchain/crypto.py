"""In-memory OpenSSL 3.5+ ML-DSA-44 adapter. Private keys never leave EVP."""
import ctypes as c
import ctypes.util
from contextlib import contextmanager
from functools import lru_cache
import os
from pathlib import Path
import sys
from typing import Protocol, runtime_checkable
from weakref import finalize

from .network import get_network

_ALG = b'ML-DSA-44'
_PUB, _SIG = 1312, 2420
_P, _S, _I, _B = c.c_void_p, c.c_size_t, c.c_int, c.c_char_p


class SignatureError(RuntimeError):
    pass


class SigningCancelled(SignatureError):
    """The user declined. Never retry automatically."""


class SigningUnavailable(SignatureError):
    """The signer did not return a result. There is no authority to submit."""


class SignatureMismatch(ValueError):
    """Wrong signature encoding, signer, digest or network."""


@runtime_checkable
class Signer(Protocol):
    """External adapter for an independently approved native transaction."""
    @property
    def pubkey(self) -> bytes:
        """Stable 01-prefixed ML-DSA-44 public key (1313 bytes)."""
        ...

    def sign(self, digest: bytes, network: str) -> bytes:
        """Sign 32 bytes in the specified domain. Append 41 hex to the result.

        Raise SigningCancelled for explicit rejection, SigningUnavailable
        for an unavailable device. Do not put private material in exceptions.
        """
        ...


class _Param(c.Structure):
    _fields_ = [('key', _B), ('data_type', c.c_uint), ('data', _P),
                ('data_size', _S), ('return_size', _S)]


def _need(ok):
    if not ok:
        raise SignatureError("OpenSSL ML-DSA-44 operation failed")


@lru_cache(maxsize=1)
def _library():
    configured = os.getenv('XCHAIN_OPENSSL_LIB')
    if configured and not Path(configured).is_absolute():
        raise SignatureError("XCHAIN_OPENSSL_LIB must be absolute")
    libname = configured or ctypes.util.find_library('crypto')
    hint = 'set XCHAIN_OPENSSL_LIB to the absolute path of OpenSSL 3.5+ libcrypto'
    # macOS's unversioned system stub is not a compatible application ABI.
    if not libname or (sys.platform == 'darwin' and libname == '/usr/lib/libcrypto.dylib'):
        raise SignatureError(hint)
    try:
        lib = c.CDLL(libname)
        lib.OpenSSL_version_num.restype = c.c_ulong
        if lib.OpenSSL_version_num() < 0x30500000:
            raise SignatureError(hint)
        def bind(name, result, *args):
            fn = getattr(lib, name)
            fn.restype, fn.argtypes = result, args
        bind('OpenSSL_version', _B, _I)
        bind('EVP_PKEY_CTX_new_from_name', _P, _P, _B, _B)
        bind('EVP_PKEY_CTX_free', None, _P)
        bind('EVP_PKEY_keygen_init', _I, _P)
        bind('EVP_PKEY_generate', _I, _P, c.POINTER(_P))
        bind('EVP_PKEY_free', None, _P)
        bind('EVP_PKEY_get_raw_public_key', _I, _P, _P, c.POINTER(_S))
        bind('EVP_PKEY_new_raw_public_key_ex', _P, _P, _B, _B, _B, _S)
        bind('EVP_MD_CTX_new', _P)
        bind('EVP_MD_CTX_free', None, _P)
        bind('OSSL_PARAM_construct_octet_string', _Param, _B, _P, _S)
        bind('OSSL_PARAM_construct_end', _Param)
        bind('EVP_DigestSignInit_ex', _I, *([_P] * 7))
        bind('EVP_DigestSign', _I, _P, _P, c.POINTER(_S), _B, _S)
        bind('EVP_DigestVerifyInit_ex', _I, *([_P] * 7))
        bind('EVP_DigestVerify', _I, _P, _B, _S, _B, _S)
    except (OSError, AttributeError) as exc:
        raise SignatureError(hint) from exc
    return lib


@contextmanager
def _owned(ptr, free):
    _need(ptr)
    try:
        yield ptr
    finally:
        free(ptr)


@contextmanager
def _message(lib, key, network, init):
    context = get_network(network).context
    buf = c.create_string_buffer(context)
    params = (_Param * 2)(lib.OSSL_PARAM_construct_octet_string(
        b'context-string', buf, len(context)), lib.OSSL_PARAM_construct_end())
    with _owned(lib.EVP_MD_CTX_new(), lib.EVP_MD_CTX_free) as md:
        _need(init(md, None, None, None, None, key, params) == 1)
        yield md


class Key:
    """Ephemeral test wallet. For persistent custody use an external signer."""
    def __init__(self):
        lib = _library()
        with _owned(lib.EVP_PKEY_CTX_new_from_name(None, _ALG, None), lib.EVP_PKEY_CTX_free) as ctx:
            key = _P()
            _need(lib.EVP_PKEY_keygen_init(ctx) == 1)
            _need(lib.EVP_PKEY_generate(ctx, c.byref(key)) == 1 and key)
            self._key = key
            finalize(self, lib.EVP_PKEY_free, key)
        buf, n = c.create_string_buffer(_PUB), _S(_PUB)
        _need(lib.EVP_PKEY_get_raw_public_key(key, buf, c.byref(n)) == 1 and n.value == _PUB)
        self._pubkey = b'\x01' + buf.raw

    @classmethod
    def generate(cls):
        return cls()

    @property
    def pubkey(self):
        return self._pubkey

    def sign(self, digest: bytes, network='xctest2') -> bytes:
        """Sign an ALL|FORKID transaction digest. Return signature incl. hash type."""
        if not isinstance(digest, bytes) or len(digest) != 32:
            raise ValueError("expected a 32-byte transaction digest")
        lib = _library()
        with _message(lib, self._key, network, lib.EVP_DigestSignInit_ex) as md:
            sig, n = c.create_string_buffer(_SIG), _S(_SIG)
            _need(lib.EVP_DigestSign(md, sig, c.byref(n), digest, len(digest)) == 1 and n.value == _SIG)
            return sig.raw + b'\x41'


def verify(pubkey: bytes, digest: bytes, signature: bytes, network='xctest2') -> bool:
    if (not all(isinstance(b, bytes) for b in (pubkey, digest, signature))
            or len(digest) != 32 or len(pubkey) != _PUB + 1 or pubkey[0] != 1
            or len(signature) != _SIG + 1 or signature[-1] != 0x41):
        return False
    lib = _library()
    with _owned(lib.EVP_PKEY_new_raw_public_key_ex(None, _ALG, None, pubkey[1:], _PUB),
                lib.EVP_PKEY_free) as key:
        with _message(lib, key, network, lib.EVP_DigestVerifyInit_ex) as md:
            result = lib.EVP_DigestVerify(md, signature[:-1], _SIG, digest, 32)
            _need(result >= 0)
            return result == 1


def checked_sign(signer: Signer, digest: bytes, network: str, *, pubkey: bytes,
                 keyword_network=False) -> bytes:
    """Request one signature and check it against the previously selected key."""
    get_network(network)
    if not isinstance(digest, bytes) or len(digest) != 32:
        raise ValueError("expected a 32-byte transaction digest")
    if not isinstance(pubkey, bytes) or len(pubkey) != _PUB + 1 or pubkey[0] != 1:
        raise ValueError("expected 01-prefixed ML-DSA-44 public key")
    try:
        # Keep each RC2 call convention. Never retry a signing request on TypeError.
        if keyword_network:
            signature = signer.sign(digest, network=network)
        else:
            signature = signer.sign(digest, network)
    except SigningCancelled:
        raise SigningCancelled("signing cancelled") from None
    except SignatureError:
        if isinstance(signer, Key):
            raise
        raise SigningUnavailable("external signing failed") from None
    except Exception:
        raise SigningUnavailable("external signing failed") from None
    if not verify(pubkey, digest, signature, network):
        raise SignatureMismatch("signer returned a mismatched signature")
    return signature


def check_environment(network='xctest2'):
    """Probe the actual SDK runtime with a disposable key. No RPC or wallet access."""
    net = get_network(network)
    lib = _library()
    key = Key.generate()
    checked_sign(key, bytes(32), net.name, pubkey=key.pubkey)
    return dict(network=net.name, signature_context=net.context.decode('ascii'),
                library=Path(lib._name).name, version=lib.OpenSSL_version(0).decode('ascii'),
                version_num=hex(lib.OpenSSL_version_num()), algorithm=_ALG.decode('ascii'),
                sign_verify=True)
