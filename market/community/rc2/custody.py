"""Only the independent claimant holds the ECDH key. The local host pins its signing key."""
import os
import re
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes as crypto_hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from xchain import verify
from terms import HASHES, canonical, commitment, hashes, require


def _point(key):
    return key.public_key().public_bytes(serialization.Encoding.X962,
                                         serialization.PublicFormat.UncompressedPoint)


def _public(raw):
    return ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), raw)


def verified_key(message, operator):
    """Check the signed transport key against the configured claimant, not an arbitrary returned key."""
    require(isinstance(message, dict), '未收到领款方加密公钥')
    key = message.get('custodyKey')
    sig = message.get('signature')
    require(message.get('pubkey') == operator.hex() and isinstance(key, str)
            and re.fullmatch('04[0-9a-f]{128}', key) and isinstance(sig, str)
            and re.fullmatch('[0-9a-f]+', sig) and len(sig) % 2 == 0
            and verify(operator, commitment('custody-key-v1', key), bytes.fromhex(sig)),
            '领款方加密公钥签名无效')
    _public(bytes.fromhex(key))
    return key


def _cipher(shared, recipient, sender, oid, fields):
    proof = hashes(fields)
    context = canonical(['xctest2', recipient, sender.hex(), oid, *(proof[k] for k in HASHES)])
    key = HKDF(algorithm=crypto_hashes.SHA256(), length=32, salt=b'ds-custody-v1',
               info=context).derive(shared)
    return AESGCM(key), context


def seal(recipient, oid, fields, secret):
    """Python sender for isolated tests and non-browser clients. The gateway never calls this."""
    private = ec.generate_private_key(ec.SECP256R1())
    sender = _point(private)
    shared = private.exchange(ec.ECDH(), _public(bytes.fromhex(recipient)))
    cipher, context = _cipher(shared, recipient, sender, oid, fields)
    nonce = os.urandom(12)
    return (sender + nonce + cipher.encrypt(nonce, secret, context)).hex()


class Receiver:
    """A restart rotates only the transport key. The existing custody vault and signer remain valid."""
    def __init__(self, signer):
        self._private = ec.generate_private_key(ec.SECP256R1())
        key = _point(self._private).hex()
        signature = signer.sign(commitment('custody-key-v1', key), network='xctest2')
        self.description = dict(pubkey=signer.pubkey.hex(), custodyKey=key, signature=signature.hex())

    def open(self, order, envelope):
        require(isinstance(order, dict) and order.get('id') and isinstance(envelope, str)
                and re.fullmatch('04[0-9a-f]{248}', envelope),
                '请使用加密保管通道')
        raw = bytes.fromhex(envelope)
        sender, nonce, ciphertext = raw[:65], raw[65:77], raw[77:]
        try:
            shared = self._private.exchange(ec.ECDH(), _public(sender))
            cipher, context = _cipher(shared, self.description['custodyKey'], sender, order['id'], order)
            return cipher.decrypt(nonce, ciphertext, context)
        except (ValueError, InvalidTag):
            raise ValueError('保管加密材料无效或已过期，请重新连接') from None
