"""xChain V1 script encoding. The node alone determines script validity."""
import hashlib
import struct


class CScriptOp(int):
    """An opcode. Plain integers in CScript are numeric operands."""


# Opcodes in node/src/script/script.h, grouped by encoded byte.
def _opcodes(first, names):
    for n, name in enumerate(names.split(), first):
        globals()['OP_' + name] = CScriptOp(n)


_opcodes(0, '0')
_opcodes(0x4c, 'PUSHDATA1 PUSHDATA2 PUSHDATA4 1NEGATE RESERVED')
_opcodes(0x51, '1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16')
_opcodes(0x61, 'NOP VER IF NOTIF BEGIN UNTIL ELSE ENDIF VERIFY RETURN')
_opcodes(0x6b, 'TOALTSTACK FROMALTSTACK 2DROP 2DUP 3DUP 2OVER 2ROT 2SWAP IFDUP DEPTH DROP DUP NIP OVER PICK ROLL ROT SWAP TUCK')
_opcodes(0x7e, 'CAT SPLIT NUM2BIN BIN2NUM SIZE INVERT AND OR XOR EQUAL EQUALVERIFY DEFINE INVOKE')
_opcodes(0x8b, '1ADD 1SUB LSHIFTNUM RSHIFTNUM NEGATE ABS NOT 0NOTEQUAL ADD SUB MUL DIV MOD LSHIFTBIN RSHIFTBIN')
_opcodes(0x9a, 'BOOLAND BOOLOR NUMEQUAL NUMEQUALVERIFY NUMNOTEQUAL LESSTHAN GREATERTHAN LESSTHANOREQUAL GREATERTHANOREQUAL MIN MAX WITHIN')
_opcodes(0xa6, 'RIPEMD160 SHA1 SHA256 HASH160 HASH256 CODESEPARATOR CHECKSIG CHECKSIGVERIFY CHECKMULTISIG CHECKMULTISIGVERIFY')
_opcodes(0xb0, 'NOP1 CHECKLOCKTIMEVERIFY CHECKSEQUENCEVERIFY NOP4 NOP5 NOP6 NOP7 NOP8 NOP9 NOP10')
_opcodes(0xba, 'CHECKDATASIG CHECKDATASIGVERIFY REVERSEBYTES CHECKPQSIG CHECKPQSIGVERIFY TXEXPIRYHEIGHT')
_opcodes(0xc0, 'INPUTINDEX ACTIVEBYTECODE TXVERSION TXINPUTCOUNT TXOUTPUTCOUNT TXLOCKTIME UTXOVALUE UTXOBYTECODE OUTPOINTTXHASH OUTPOINTINDEX INPUTBYTECODE INPUTSEQUENCENUMBER OUTPUTVALUE OUTPUTBYTECODE')
_opcodes(0xce, 'UTXOTOKENCATEGORY UTXOTOKENCOMMITMENT UTXOTOKENAMOUNT OUTPUTTOKENCATEGORY OUTPUTTOKENCOMMITMENT OUTPUTTOKENAMOUNT')
OP_FALSE, OP_TRUE = OP_0, OP_1
OP_NOP2, OP_NOP3 = OP_CHECKLOCKTIMEVERIFY, OP_CHECKSEQUENCEVERIFY


def sha256(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


def hash256(data: bytes) -> bytes:
    return sha256(sha256(data))


def push(data: bytes) -> bytes:
    """Encode a byte vector, distinct from a numeric operand such as 1."""
    if not isinstance(data, bytes):
        raise TypeError("byte vector expected")
    n = len(data)
    if n < 76:
        return bytes([n]) + data
    if n <= 255:
        return struct.pack('<BB', OP_PUSHDATA1, n) + data
    if n <= 65535:
        return struct.pack('<BH', OP_PUSHDATA2, n) + data
    return struct.pack('<BI', OP_PUSHDATA4, n) + data


def _operand(value):
    if isinstance(value, CScriptOp):
        return bytes([value])
    if isinstance(value, bytes):
        return push(value)
    if type(value) is not int:
        raise TypeError("expected opcode, integer, or bytes")
    if value == -1:
        return bytes([OP_1NEGATE])
    if 0 <= value <= 16:
        return bytes([0 if not value else OP_1 + value - 1])
    n = abs(value)
    data = bytearray(n.to_bytes((n.bit_length()+7)//8, "little"))
    if data[-1] & 128:
        data.append(0)
    if value < 0:
        data[-1] |= 128
    return push(bytes(data))


class CScript(bytes):
    def __new__(cls, source=b''):
        raw = source if isinstance(source, bytes) else b''.join(map(_operand, source))
        return super().__new__(cls, raw)


def p2pqh(pubkey: bytes) -> bytes:
    """Lock to the SHA-256 of the whole ML-DSA-44 public key element."""
    if not isinstance(pubkey, bytes) or len(pubkey) != 1313 or pubkey[0] != 1:
        raise ValueError("expected ML-DSA-44 public key with algorithm byte")
    return CScript([OP_DUP, OP_SHA256, sha256(pubkey), OP_EQUALVERIFY, OP_CHECKPQSIG])


def p2sh32(redeem: bytes) -> bytes:
    if not isinstance(redeem, bytes) or not redeem:
        raise ValueError("expected redeem script")
    return CScript([OP_HASH256, hash256(redeem), OP_EQUAL])
