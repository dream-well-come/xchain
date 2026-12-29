"""Domain-separated wallet messages. Chain transaction signatures retain their native context."""
import os
import re
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA44PublicKey
from xchain import sha256, verify

ORIGINS = (b'http://127.0.0.1:4179', b'http://127.0.0.1:4178')
CONTEXT = b'XCHAIN-web-xctest2-msg-v1'


def team_origin():
    if 'WEB3AI_PUBLIC_ORIGIN' not in os.environ:
        return ORIGINS[1]
    site = os.environ['WEB3AI_PUBLIC_ORIGIN']
    labels = site.removeprefix('https://').split('.')
    if (not site.startswith('https://') or len(site) > 261 or len(labels) < 2 or site.endswith('.localhost')
            or site in ('https://wallet.xchain-team.workers.dev','https://faucet.xchain-team.workers.dev')
            or not re.match('[a-z]', labels[-1])
            or any(not re.fullmatch('[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', s) for s in labels)):
        raise ValueError('需要唯一的小写 HTTPS 域名，不含端口、路径或凭据')
    return site.encode('ascii')


def valid_port():
    port = os.getenv('PORT', '')
    if 'WEB3AI_PUBLIC_ORIGIN' not in os.environ:
        return port == '4178'
    team_origin()
    return bool(re.fullmatch('[1-9][0-9]{3,4}', port)) and 1024 <= int(port) <= 65535


def check_message(pubkey, digest, signature, purpose, origin):
    allowed = (team_origin(),) if 'WEB3AI_PUBLIC_ORIGIN' in os.environ else ORIGINS
    if (origin not in allowed or len(signature) != 2420 or len(pubkey) != 1313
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
    # Tag 2 names the one pinned deployment. Never infer an origin from a receipt.
    if 'WEB3AI_PUBLIC_ORIGIN' in os.environ:
        return (len(signature) == 2425 and signature[:5] == b'WEB1\x02'
                and check_message(pubkey, digest, signature[5:], purpose, team_origin()))
    if len(signature) == 2421:
        return verify(pubkey, digest, signature)
    if len(signature) != 2425 or signature[:4] != b'WEB1' or signature[4] >= len(ORIGINS):
        return False
    return check_message(pubkey, digest, signature[5:], purpose, ORIGINS[signature[4]])
