from decimal import Decimal
import json
from pathlib import Path
import unittest
from unittest.mock import patch

from xchain import (address, address_script, script_address, p2pqh, p2sh32, Key, verify, Client,
                    RPCError, TxInput, TxOutput, Transaction, TX_EXPIRY_VERSION, CScript,
                    sha256, get_network, NetworkError, check_rules)
from xchain.script import OP_DUP, OP_SHA256, push
from xchain.transaction import compact
from xchain.protocol import Record

VECTOR = Path(__file__).resolve().parents[1] / 'vectors' / 'native.json'


class ScriptTests(unittest.TestCase):
    def test_push_length(self):
        for size, header in [(0, '00'), (1,'01'), (75,'4b'), (76,'4c4c'), (255,'4cff'),
                             (256,'4d0001'), (65535,'4dffff'), (65536,'4e00000100')]:
            with self.subTest(size=size):
                data = b'p'*size
                self.assertEqual(push(data), bytes.fromhex(header) + data)

    def test_script(self):
        self.assertEqual(CScript([OP_DUP,OP_SHA256, b'\x01', 1, -1, 0, -127, -128, 128]),
                         bytes.fromhex('76a80101514f0001ff028080028000'))
        self.assertRaises(TypeError, CScript, [True])
        self.assertRaises(ValueError, p2sh32, b'')
        self.assertRaises(ValueError, p2pqh, bytes(1313))

    def test_compact(self):
        for val, encoded in [(252,'fc'), (253,'fdfd00'), (65536,'fe00000100'),
                             (2**32, 'ff0000000001000000')]:
            self.assertEqual(compact(val).hex(), encoded)
        self.assertRaises(ValueError, compact, -1)


class TransactionTests(unittest.TestCase):
    def setUp(self):
        self.point = TxInput('3A'*32, 4, sequence=0xfffffffe)
        self.out = TxOutput(500_000, p2sh32(b'\x51'))
        self.tx = Transaction([self.point], [self.out], locktime=100, expiry=101)

    def test_versions(self):
        for v, expiry in [(1, 0), (2, 0), (TX_EXPIRY_VERSION, 0), (TX_EXPIRY_VERSION, 0xffffffff)]:
            tx = Transaction([self.point], [self.out], 100, expiry, v)
            self.assertEqual(Transaction.parse(tx.serialize()), tx)
            self.assertEqual(tx.txid, Transaction.parse(tx.serialize()).txid)
        self.assertRaises(ValueError, Transaction, [self.point],[self.out], 100, 100)
        self.assertRaises(ValueError, Transaction, [self.point],[self.out], 0, 101, 1)

    def test_rejects_bad_encoding(self):
        raw = self.tx.serialize()
        for bad in [raw[:4]+b'\xfd\x01\x00'+raw[5:], raw[:-1], raw+b'\0', b'', b'\0'*4 + raw[4:]]:
            self.assertRaises(ValueError, Transaction.parse, bad)

    def test_values(self):
        self.assertEqual(self.point.txid, '3a'*32)
        for bad in [1.0, True, -1, 2**63, Decimal('0.5')]:
            self.assertRaises(ValueError, TxOutput, bad, self.out.script)
        self.assertRaises(ValueError, TxInput, 'z'*64, 1)
        self.assertRaises(ValueError, TxOutput, 1, b'\x6a')
        self.assertRaises(ValueError, TxOutput, 1, b'\xef')
        self.assertRaises(ValueError, Transaction, [], [self.out])
        self.assertRaises(ValueError, Transaction, [self.point, self.point], [self.out])

    def test_fee(self):
        self.assertEqual(self.tx.fee([TxOutput(520_000,self.out.script)]), 20_000)
        self.assertRaises(ValueError, self.tx.fee, [])
        self.assertRaises(ValueError, self.tx.fee, [TxOutput(1, self.out.script)])

    def test_sighash(self):
        self.assertRaises(ValueError, self.tx.sighash, 0, self.out, b'\x52')
        old = self.tx.sighash(0, self.out, b'\x51')
        changed = Transaction([self.point], [self.out], locktime=100, expiry=102)
        self.assertNotEqual(old, changed.sighash(0, self.out, b'\x51'))
        self.assertEqual(old, self.tx.with_script(0, b'\x51').sighash(0, self.out, b'\x51'))

    def test_vectors(self):
        data = json.loads(VECTOR.read_text())
        self.assertEqual(address_script(data['payment_address']).hex(), data['payment_script'])
        note = Record.parse(bytes.fromhex(data['record_script']))
        self.assertTrue(note.matches(data['data_utf8'].encode()))
        self.assertEqual(note.encode().hex(), data['record'])
        prev = TxOutput(data['prev_amount'], bytes.fromhex(data['prev_script']))
        for case in data['cases']:
            tx = Transaction.parse(bytes.fromhex(case['encoded']))
            self.assertEqual(tx.serialize().hex(), case['encoded'])
            self.assertEqual(tx.txid, case['unsigned_txid'])
            self.assertEqual(tx.sighash(0, prev, bytes.fromhex(data['prev_redeem'])).hex(),
                             case['digest_all_forkid'])


class SignerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.key = Key.generate()

    def test_sign_verify(self):
        d = sha256(b'local verification')
        sig = self.key.sign(d)
        self.assertEqual(len(sig), 2421)
        self.assertTrue(verify(self.key.pubkey, d, sig))
        self.assertFalse(verify(self.key.pubkey, d, sig, 'regtest'))
        self.assertFalse(verify(self.key.pubkey, d, sig[:-1]))
        self.assertRaises(ValueError, self.key.sign, b'x')

    def test_network(self):
        self.assertRaises(NetworkError, get_network, 'xctest')
        for net in ('xctest2','xcpriv','regtest'):
            a = address(self.key.pubkey, net)
            self.assertEqual(address_script(a, net), p2pqh(self.key.pubkey))
            self.assertEqual(address_script(a.upper(), net), p2pqh(self.key.pubkey))
        self.assertRaises(ValueError, address_script, a)
        a = address(self.key.pubkey)
        self.assertTrue(a.startswith('xctesttwo:'))
        self.assertRaises(ValueError, address_script, a[0].upper()+a[1:])
        self.assertRaises(ValueError, address_script, a[:-1]+('x' if a[-1]!='x' else 'y'))
        self.assertEqual(address_script(script_address(b'y')), p2sh32(b'y'))

    def test_sign_payment(self):
        prev = TxOutput(200_000, p2pqh(self.key.pubkey))
        tx = Transaction([TxInput('33'*32, 0)], [TxOutput(180_000,prev.script)])
        signed = tx.sign(0, prev, self.key)
        self.assertEqual(len(signed.serialize()), 3839)
        self.assertEqual(Transaction.parse(signed.serialize()), signed)
        self.assertRaises(ValueError, tx.sign, 0, prev, Key.generate())


class ClientTests(unittest.TestCase):
    def setUp(self):
        self.client = Client(18443, cookie=Path('absent-node-cookie'))
        self.rules = dict(profile='xchain-v1-testnet2', network='xctest2', pq_active=True,
                          signature_context='XCHAIN-xctest2-tx-v1', expiry_active=True,
                          expiry_version=TX_EXPIRY_VERSION, vm_budget_active=True, pq_check_points=48000,
                          transaction_bytes=None, script_bytes=None, pq_unlock_bytes=None,
                          next_height=101, tip='dd'*32, standard_transaction_bytes=100000)
        self.out = TxOutput(1_000_000, p2sh32(b'\x52'))
        self.tx = Transaction([TxInput('d0'*32,4)], [self.out], expiry=101)

    def test_rules(self):
        self.assertEqual(check_rules(self.rules), self.rules)
        for field, value in [('profile','other'), ('network','xcpriv'), ('expiry_active',False),
                             ('transaction_bytes',1_000_000), ('signature_context','XCHAIN-regtest-tx-v1')]:
            self.assertRaises(NetworkError, check_rules, dict(self.rules, **{field:value}))
        del self.rules['script_bytes']
        self.assertRaises(NetworkError, check_rules, self.rules)
        self.assertRaises(ValueError, Client, 0, cookie='unused')

    def test_preflight(self):
        with patch.object(self.client, 'call', return_value=self.rules) as call:
            self.rules['next_height'] = 102
            self.assertRaises(ValueError, self.client.preflight, self.tx)
            call.assert_called_once_with('getxchainrules')

    def test_pinned_genesis(self):
        self.client.genesis = 'aa'*32
        with patch.object(self.client, 'call', side_effect=[self.rules, 'bb'*32]):
            self.assertRaises(NetworkError, self.client.rules)

    def test_get_output(self):
        output = dict(value=Decimal('0.01000000'), scriptPubKey=dict(hex=self.out.script.hex()))
        with patch.object(self.client, 'call', side_effect=[self.rules, output]):
            self.assertEqual(self.client.get_output(self.tx.txid, 0), self.out)
        with patch.object(self.client, 'call', side_effect=[self.rules, None]):
            self.assertIsNone(self.client.get_output(self.tx.txid, 0))

    def test_unknown_after_expiry(self):
        self.rules['next_height'] = 102
        replies = [self.rules, RPCError(-5, 'no result'), self.rules['tip']]
        with patch.object(self.client, 'call', side_effect=replies):
            result = self.client.status(self.tx)
            self.assertTrue(result['past_expiry'])
            self.assertEqual(result['state'], 'unknown')

    def test_changed_tip(self):
        with patch.object(self.client, 'call', side_effect=[self.rules, None, 'ab'*32]):
            self.assertRaises(RPCError, self.client.status, self.tx)

    def test_no_blind_submit(self):
        denied = [dict(txid=self.tx.txid, allowed=False)]
        with patch.object(self.client, 'call', side_effect=[self.rules, denied]) as call:
            self.assertRaises(RPCError, self.client.broadcast, self.tx)
            self.assertEqual(call.call_count, 2)


if __name__ == '__main__':
    unittest.main()
