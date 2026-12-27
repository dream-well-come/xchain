"""Native paired credential scripts adapted from review11 and round2 for XCAI v1."""
from .. import script as s
from ..script import hash256, p2sh32 as address
from .records import ACCOUNT, header

HEAD = header(ACCOUNT)
START, CANCEL, FINISH, ROTATE = range(1, 5)


def _publish():
    # A co-spent funds output pays the fee. Return the exact credential.
    return [s.OP_TXOUTPUTCOUNT, 2, s.OP_EQUALVERIFY,
            0, s.OP_UTXOBYTECODE, 0, s.OP_OUTPUTBYTECODE, s.OP_EQUALVERIFY,
            1, s.OP_OUTPUTBYTECODE, 1, s.OP_SPLIT, s.OP_DROP,
            bytes([s.OP_RETURN]), s.OP_EQUALVERIFY]


def _validate(hashes, delay):
    if (len(hashes) != 3 or not all(type(h) is bytes and len(h) == 32 for h in hashes)
            or len(set(hashes)) != 3):
        raise ValueError("three distinct 32-byte public key fingerprints required")
    if type(delay) is not int or not 720 <= delay <= 5040:
        raise ValueError("invalid block delay")


def _input_outputs():
    # A second native input funds the transaction. It cannot reduce the credential.
    return [s.OP_INPUTINDEX, 0, s.OP_EQUALVERIFY, s.OP_TXINPUTCOUNT, 2, s.OP_EQUALVERIFY,
            0, s.OP_UTXOVALUE, s.OP_DUP, 0, s.OP_GREATERTHAN, s.OP_VERIFY,
            0, s.OP_OUTPUTVALUE, s.OP_EQUALVERIFY,
            1, s.OP_OUTPUTVALUE, 0, s.OP_EQUALVERIFY,
            0, s.OP_UTXOTOKENCATEGORY, 0, s.OP_EQUALVERIFY,
            1, s.OP_UTXOTOKENCATEGORY, 0, s.OP_EQUALVERIFY,
            0, s.OP_OUTPUTTOKENCATEGORY, 0, s.OP_EQUALVERIFY,
            1, s.OP_OUTPUTTOKENCATEGORY, 0, s.OP_EQUALVERIFY]


def _hash_at(index):
    return [s.OP_ACTIVEBYTECODE, index * 33 + 1, s.OP_SPLIT, s.OP_NIP, 32, s.OP_SPLIT, s.OP_DROP]


def _check_signature():
    # Only approve the whole transaction (ALL | FORKID).
    return [s.OP_OVER, 2420, s.OP_SPLIT, s.OP_SWAP, s.OP_DROP, b"\x41",
            s.OP_EQUALVERIFY, s.OP_CHECKPQSIGVERIFY]


def _check(index):
    return [s.OP_DUP, s.OP_SHA256] + _hash_at(index) + [s.OP_EQUALVERIFY] + _check_signature()


# First 99 bytes = three 32-byte pushes, then a two-byte number and a role.
ROLE = 102
PUBLISH, CHANGE, RECOVER = range(3)


def _at(offset, size):
    return [s.OP_ACTIVEBYTECODE, offset, s.OP_SPLIT, s.OP_NIP, size, s.OP_SPLIT, s.OP_DROP]


def _delay():
    return _at(100, 2) + [s.OP_BIN2NUM]


def _addr():
    return [bytes([s.OP_HASH256, 32]), s.OP_SWAP, s.OP_CAT, bytes([s.OP_EQUAL]), s.OP_CAT]


def _partner(role):
    # Rebuild the complementary lock from the actual executing bytecode.
    return [s.OP_ACTIVEBYTECODE, ROLE, s.OP_SPLIT, 1, s.OP_SPLIT, s.OP_NIP,
            bytes([s.OP_1 if role else s.OP_0]), s.OP_SWAP, s.OP_CAT, s.OP_CAT,
            s.OP_HASH256] + _addr() + [role, s.OP_UTXOBYTECODE, s.OP_EQUALVERIFY]


def _amounts():
    rules = [s.OP_TXINPUTCOUNT, 3, s.OP_EQUALVERIFY, s.OP_TXOUTPUTCOUNT, 3, s.OP_EQUALVERIFY,
             2, s.OP_UTXOVALUE, 0, s.OP_GREATERTHAN, s.OP_VERIFY, 2, s.OP_OUTPUTVALUE, 0, s.OP_EQUALVERIFY]
    for i in (0, 1, 2):
        rules += [i, s.OP_UTXOTOKENCATEGORY, 0, s.OP_EQUALVERIFY,
                  i, s.OP_OUTPUTTOKENCATEGORY, 0, s.OP_EQUALVERIFY]
    for i in (0, 1):
        rules += [i, s.OP_UTXOVALUE, s.OP_DUP, 0, s.OP_GREATERTHAN, s.OP_VERIFY,
                  i, s.OP_OUTPUTVALUE, s.OP_EQUALVERIFY]
    return rules


def _note(phase):
    # Stack keeps the new identity hash. Transaction ancestry determines DID.
    return [s.OP_DUP, 2, s.OP_OUTPUTBYTECODE, 9, s.OP_SPLIT, s.OP_SWAP,
            b"\x6a\x48" + HEAD, s.OP_EQUALVERIFY, 32, s.OP_SPLIT, s.OP_NIP,
            s.OP_SWAP, phase, s.OP_SWAP, s.OP_CAT, s.OP_EQUALVERIFY]


def _dest(index):
    return _addr() + [index, s.OP_OUTPUTBYTECODE, s.OP_EQUALVERIFY]


def _new_pair():
    # Three distinct commitments. Reuse this exact template and delay.
    ops = []
    for i in range(3):
        ops += [i, s.OP_PICK, s.OP_SIZE, 32, s.OP_EQUALVERIFY, s.OP_DROP]
    for a, b in ((0, 1), (0, 2), (1, 2)):
        ops += [a, s.OP_PICK, b+1, s.OP_PICK, s.OP_EQUAL, s.OP_NOT, s.OP_VERIFY]
    for i in range(3):
        ops += [b"\x20", s.OP_SWAP, s.OP_CAT]
        if i < 2:
            ops += [s.OP_TOALTSTACK]
    return ops + [s.OP_FROMALTSTACK, s.OP_CAT, s.OP_FROMALTSTACK, s.OP_CAT,
                  s.OP_DUP] + _at(0, 99) + [s.OP_EQUAL, s.OP_NOT, s.OP_VERIFY,
                  s.OP_ACTIVEBYTECODE, 99, s.OP_SPLIT, s.OP_NIP, s.OP_CAT,
                  s.OP_DUP, s.OP_HASH256, s.OP_SWAP, ROLE, s.OP_SPLIT,
                  1, s.OP_SPLIT, s.OP_NIP, bytes([s.OP_1]), s.OP_SWAP,
                  s.OP_CAT, s.OP_CAT, s.OP_HASH256]  # id hash, funds hash


def _siblings():
    return [0, s.OP_OUTPOINTTXHASH, 1, s.OP_OUTPOINTTXHASH, s.OP_EQUALVERIFY,
            0, s.OP_OUTPOINTINDEX, 0, s.OP_EQUALVERIFY,
            1, s.OP_OUTPOINTINDEX, 1, s.OP_EQUALVERIFY]


def waiting_funds():
    # Can only be spent together with output zero of the same signed request.
    return s.CScript([s.OP_INPUTINDEX, 1, s.OP_EQUALVERIFY] + _siblings() + [s.OP_1])


# Pending payload = new id hash, new funds hash, both original output scripts,
# old phone fingerprint, last cancellation height, delay. Offsets include push.
HEADER = bytes([s.OP_PUSHDATA1, 172])


def _wait_tail():
    return bytes(s.CScript([s.OP_DROP, s.OP_INPUTINDEX, 0, s.OP_EQUALVERIFY] +
        _siblings() + _amounts() + [s.OP_IF, s.OP_TXEXPIRYHEIGHT, s.OP_DUP,
        s.OP_0NOTEQUAL, s.OP_VERIFY] + _at(168, 4) + [
        s.OP_BIN2NUM, s.OP_LESSTHANOREQUAL, s.OP_VERIFY, s.OP_DUP, s.OP_SHA256]
        + _at(136, 32) + [s.OP_EQUALVERIFY] + _check_signature() +
        _at(2, 32) + _note(CANCEL) + [s.OP_DROP] +
        _at(66, 35) + [0, s.OP_OUTPUTBYTECODE, s.OP_EQUALVERIFY] +
        _at(101, 35) + [1, s.OP_OUTPUTBYTECODE, s.OP_EQUALVERIFY, s.OP_ELSE] +
        _at(172, 2) + [s.OP_BIN2NUM, s.OP_CHECKSEQUENCEVERIFY, s.OP_DROP] +
        _at(2, 32) + _note(FINISH) + _dest(0) + _at(34, 32) + _dest(1) +
        [s.OP_ENDIF, s.OP_1]))


def waiting(old, new, start, delay):
    data = (hash256(identity(new, delay)) + hash256(funds(new, delay)) +
            bytes(address(identity(old, delay))) + bytes(address(funds(old, delay))) +
            old[0] + (start + delay - 1).to_bytes(4, "little") + delay.to_bytes(2, "little"))
    assert len(data) == HEADER[1]
    return s.CScript(HEADER + data + _wait_tail())


def _request():
    return ([s.OP_TXLOCKTIME, s.OP_CHECKLOCKTIMEVERIFY, s.OP_DUP,
            500_000_000, s.OP_LESSTHAN, s.OP_VERIFY, s.OP_1ADD,
            s.OP_TXEXPIRYHEIGHT, s.OP_EQUALVERIFY, 2, s.OP_PICK] + _hash_at(0) + [
            s.OP_EQUAL, s.OP_NOT, s.OP_VERIFY] + _new_pair() + [s.OP_SWAP] + _note(START) + [
            s.OP_SWAP, s.OP_CAT, HEADER, s.OP_SWAP, s.OP_CAT,
            0, s.OP_UTXOBYTECODE, s.OP_CAT, 1, s.OP_UTXOBYTECODE, s.OP_CAT] +
            _hash_at(0) + [s.OP_CAT, s.OP_TXLOCKTIME] + _delay() + [
            s.OP_ADD, 4, s.OP_NUM2BIN, s.OP_CAT] + _at(100, 2) + [
            s.OP_CAT, _wait_tail(), s.OP_CAT, s.OP_HASH256] + _dest(0) + [
            1, s.OP_OUTPUTBYTECODE, bytes(address(waiting_funds())), s.OP_EQUALVERIFY])


def _program(hashes, delay, role):
    _validate(hashes, delay)
    # Daily spending has no value or payee filter. Only the paired branch
    # binds the input position, the companion credential and its two signatures.
    money = ([s.OP_IF, s.OP_INPUTINDEX, 1, s.OP_EQUALVERIFY,
              s.OP_TXINPUTCOUNT, 3, s.OP_EQUALVERIFY] + _partner(0) +
             [s.OP_ELSE] + _check(0) + [s.OP_ENDIF])
    cred = ([s.OP_INPUTINDEX, 0, s.OP_EQUALVERIFY] + _partner(1) + [
        s.OP_DUP, 0, 3, s.OP_WITHIN, s.OP_VERIFY, s.OP_DUP, 0, s.OP_NUMEQUAL, s.OP_IF,
        s.OP_DROP] + _check(0) + _input_outputs() + _publish() + [
        s.OP_ELSE] + _amounts() + [RECOVER, s.OP_NUMEQUAL, s.OP_IF] +
        _check(1) + _check(2) + _request() + [s.OP_ELSE, s.OP_IF] +
        _check(0) + _check(1) + [s.OP_ELSE] + _check(0) + _check(2) +
        [s.OP_ENDIF] + _new_pair() + _dest(1) + _note(ROTATE) + _dest(0) +
        [s.OP_ENDIF, s.OP_ENDIF])
    return s.CScript(list(hashes) + [delay, role, s.OP_TOALTSTACK, s.OP_2DROP,
        s.OP_2DROP, s.OP_FROMALTSTACK, s.OP_IF] + money +
        [s.OP_ELSE] + cred + [s.OP_ENDIF, s.OP_1])


def funds(hashes, delay=1440):
    return _program(hashes, delay, 1)


def identity(hashes, delay=1440):
    return _program(hashes, delay, 0)


def _parse(raw, factory):
    if not isinstance(raw, bytes):
        raise ValueError("expected template bytes")
    keys = tuple(bytes(raw[i+1:i+33]) for i in (0, 33, 66))
    delay = int.from_bytes(raw[100:102], "little")
    if factory(keys, delay) != raw:
        raise ValueError("unexpected account template")
    return keys, delay


def parse_funds(redeem):
    return _parse(redeem, funds)


def parse_identity(redeem):
    return _parse(redeem, identity)
