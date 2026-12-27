#!/usr/bin/env python3
"""Reconstruct the fixed rehearsal genesis, then verify the byte-for-byte copy.
No key generation, node calls, edits to consensus, public release or mining."""
import hashlib, json, struct, sys
from pathlib import Path
from testnet import HERE, NET, PIN, check_genesis, require


def dsha(data):
    return hashlib.sha256(hashlib.sha256(data).digest()).digest()


def make_genesis():
    message=b'xChain Testnet 2 isolated rehearsal 2026-12-18 XCAI v1'
    script=bytes.fromhex('04ffff001d0104')+bytes([len(message)])+message
    tx=(struct.pack('<IB',1,1)+bytes(32)+bytes.fromhex('ffffffff')+bytes([len(script)])+script+
        bytes.fromhex('ffffffff01')+struct.pack('<Q',50*100_000_000)+bytes.fromhex('016a00000000'))
    header=struct.pack('<I',1)+bytes(32)+dsha(tx)+struct.pack('<III',1797584400,0x1d00ffff,0)
    require(dsha(header)[::-1].hex()==PIN, 'header identity mismatch')
    return header+b'\x01'+tx


if __name__=='__main__':
    block=make_genesis()
    require(block.hex()==(HERE/'genesis.hex').read_text().strip(), 'node genesis mismatch')
    print(json.dumps({**check_genesis(),'merkle_root':block[36:68][::-1].hex(),'bits':'1d00ffff','nonce':0,
                      'serialized_block':block.hex()},indent=2))
