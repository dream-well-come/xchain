"""Domain-separated wallet messages. Chain transaction signatures retain their native context."""
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA44PublicKey
from xchain import sha256, verify

ORIGINS = (b'http://127.0.0.1:4179', b'http://127.0.0.1:4178')
CONTEXT = b'XCHAIN-web-xctest2-msg-v1'


def check_message(pubkey, digest, signature, purpose, origin):
    if (origin not in ORIGINS or len(signature) != 2420 or len(pubkey) != 1313
            or pubkey[0] != 1 or len(digest) != 32):
        return False
    message = sha256(b'xchain-web/1\0' + origin + b'\0' + purpose.encode('ascii') + b'\0' + digest)
    try:
        MLDSA44PublicKey.from_public_bytes(pubkey[1:]).verify(signature, message, CONTEXT)
        return True
    except (InvalidSignature, ValueError):
        return False


def approved(pubkey, digest, signature, purpose):
    # Existing signed records use the xctest2 transaction context. New website
    # records include a format discriminator and the exact authorized origin.
    if len(signature) == 2421:
        return verify(pubkey, digest, signature)
    if len(signature) != 2425 or signature[:4] != b'WEB1' or signature[4] >= len(ORIGINS):
        return False
    return check_message(pubkey, digest, signature[5:], purpose, ORIGINS[signature[4]])
