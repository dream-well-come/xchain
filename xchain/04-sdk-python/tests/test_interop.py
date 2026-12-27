"""RC2 extension checks. Disposable signing keys, simulated RPC replies, no node writes."""
import ctypes.util
from decimal import Decimal
import os
import sys
import unittest
from unittest.mock import patch

from xchain import (Client, Key, NetworkError, RPCError, Transaction, TxInput, TxOutput,
                    TX_EXPIRY_VERSION, p2pqh, sha256)
from xchain.crypto import (Signer, SigningCancelled, SigningUnavailable, SignatureError,
                           SignatureMismatch, checked_sign, check_environment, _library)
from xchain.protocol import Account, Coin, Record, Reference


class External:
    def __init__(self, key, action):
        self.pubkey = key.pubkey
        self.requests = 0
        self.action = action

    def sign(self, digest, network):
        self.requests += 1
        return self.action(digest, network)


class SigningTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.key, cls.other, card = Key.generate(), Key.generate(), Key.generate()
        cls.account = Account.public(cls.key.pubkey, cls.other.pubkey, card.pubkey)
        cls.coin = Coin('01'*32, 0, TxOutput(300_000, cls.account.lock))
        cls.prev = TxOutput(300_000, p2pqh(cls.key.pubkey))
        cls.tx = Transaction((cls.coin.input(),), (TxOutput(250_000, cls.other_script()),))

    @classmethod
    def other_script(cls):
        return p2pqh(cls.other.pubkey)

    def test_runtime(self):
        info = check_environment()
        self.assertGreaterEqual(int(info['version_num'], 16), 0x30500000)
        self.assertTrue(info['sign_verify'])
        self.assertTrue(info['version'] and info['library'])
        self.assertEqual(info['signature_context'], 'XCHAIN-xctest2-tx-v1')
        self.assertNotIn('/', info['library'])

    def test_old_library(self):
        with patch.dict(os.environ, {'XCHAIN_OPENSSL_LIB': '/old/libcrypto'}), \
                patch('xchain.crypto.c.CDLL') as load:
            load.return_value.OpenSSL_version_num.return_value = 0x300000d0
            self.assertRaisesRegex(SignatureError, 'OpenSSL 3.5', _library.__wrapped__)

    @unittest.skipUnless(sys.platform == 'darwin' and
                         ctypes.util.find_library('crypto.46') == '/usr/lib/libcrypto.46.dylib',
                         'versioned macOS system library unavailable')
    def test_system_library_incompatible(self):
        # Probe in isolation without replacing the cached library used by active keys.
        with patch.dict(os.environ, {'XCHAIN_OPENSSL_LIB': '/usr/lib/libcrypto.46.dylib'}):
            self.assertRaisesRegex(SignatureError, 'OpenSSL 3.5', _library.__wrapped__)

    def test_external_signer(self):
        signer = External(self.key, self.key.sign)
        self.assertIsInstance(signer, Signer)
        tx = self.tx.sign(0, self.prev, signer)
        payment = self.account.pay(self.coin, signer, self.tx.outputs, 50_000)
        self.assertTrue(tx.inputs[0].script and payment.inputs[0].script)
        self.assertEqual(signer.requests, 2)

    def test_no_request_for_unknown_network_or_bad_input(self):
        signer = External(self.key, self.key.sign)
        self.assertRaises(NetworkError, self.tx.sign, 0, self.prev, signer, 'unsupported')
        self.assertRaises(ValueError, checked_sign, signer, b'', 'xctest2', pubkey=signer.pubkey)
        self.assertRaises(ValueError, checked_sign, signer, bytes(32), 'xctest2', pubkey=bytes(1313))
        self.assertEqual(signer.requests, 0)

    def test_cancel_without_retry(self):
        def deny(digest, network):
            raise SigningCancelled()
        signer = External(self.key, deny)
        self.assertRaises(SigningCancelled, self.tx.sign, 0, self.prev, signer)
        self.assertEqual(signer.requests, 1)

    def test_device_error_without_retry(self):
        def broken(digest, network):
            raise TimeoutError('do not relay device diagnostics')
        signer = External(self.key, broken)
        with self.assertRaises(SigningUnavailable) as exc:
            self.account.pay(self.coin, signer, self.tx.outputs, 50_000)
        self.assertNotIn('diagnostics', str(exc.exception))
        self.assertEqual(signer.requests, 1)

    def test_mismatched_signatures_rejected_before_construction(self):
        for action in (self.other.sign, lambda digest, network: self.key.sign(digest, 'regtest'),
                       lambda digest, network: self.key.sign(digest, network)[:-1],
                       lambda digest, network: self.key.sign(digest, network)[:-1] + b'\x00'):
            with self.subTest(action=action):
                signer = External(self.key, action)
                self.assertRaises(SignatureMismatch, self.tx.sign, 0, self.prev, signer)
                self.assertRaises(SignatureMismatch, self.account.pay, self.coin, signer,
                                  self.tx.outputs, 50_000)
                self.assertEqual(signer.requests, 2)


class DigestTests(unittest.TestCase):
    def test_precomputed(self):
        content = b'XCAI example\0'
        digest = sha256(content)
        ref = Reference(bytes(range(32)).hex(), 513)
        for parent in (None, ref):
            record = Record.data_hash(digest, parent)
            self.assertEqual(record, Record.data(content, parent))
            self.assertNotEqual(record, Record.data(digest, parent))
            self.assertEqual(Record.parse(record.script).parent, parent)
            self.assertTrue(record.matches(content))

    def test_digest_shape(self):
        for bad in (bytes(31), bytes(33), 'ff'*32, None, 32):
            self.assertRaises(ValueError, Record.data_hash, bad)
        self.assertRaises(ValueError, Record.data_hash, bytes(32), 'not a reference')


class BatchTests(unittest.TestCase):
    def setUp(self):
        self.genesis, self.tip = 'a1'*32, 'b2'*32
        self.client = Client(18443, cookie='unused', genesis=self.genesis)
        self.rules = dict(profile='xchain-v1-testnet2', network='xctest2', pq_active=True,
                          signature_context='XCHAIN-xctest2-tx-v1', expiry_active=True,
                          expiry_version=TX_EXPIRY_VERSION, vm_budget_active=True, pq_check_points=48000,
                          transaction_bytes=None, script_bytes=None, pq_unlock_bytes=None,
                          next_height=2, tip=self.tip, genesis=self.genesis)
        self.tx = Transaction((TxInput('01'*32, 0),), (TxOutput(150_000, b'\x51'),))
        self.output = dict(value=Decimal('0.00150000'), bestblock=self.tip,
                           scriptPubKey={'hex': '51'})
        self.block = dict(height=1, hash=self.tip, previousblockhash=self.genesis,
                          confirmations=1, tx=[self.tx.txid], nTx=1)
        self.expected = dict(getxchainrules=lambda: self.rules,
                             getblockhash=lambda h: self.tip if h else self.genesis,
                             getbestblockhash=lambda: self.tip,
                             gettxout=lambda txid, n, mempool: None if n else self.output,
                             getblock=lambda b, v: self.block,
                             getrawtransaction=lambda txid, v, block: self.tx.serialize().hex())
        self.posts = []
        self.corrupt = lambda rows: rows
        self.client._post = self.reply
        self.points = [(self.tx.txid, 0), (self.tx.txid, 1)]

    def reply(self, query, method):
        self.posts.append(query)
        rows = [dict(id=r['id'], result=self.expected[r['method']](*r['params'])) for r in query]
        return self.corrupt(rows)[::-1], 200

    def test_empty_and_invalid_batches(self):
        self.assertEqual(self.client.get_outputs([]), ())
        self.assertEqual(self.client.get_blocks([]), ())
        self.assertRaises(ValueError, self.client.get_outputs, [('bad', 0)])
        self.assertRaises(ValueError, self.client.get_outputs, [], include_mempool=1)
        for invalid in ([0], [True], [2,1], [4,4]):
            self.assertRaises(ValueError, self.client.get_blocks, invalid)
        self.assertFalse(self.posts)

    def test_reordered_results_and_duplicates(self):
        out = self.client.get_outputs(self.points * 2, include_mempool=False)
        self.assertEqual(out, (self.tx.outputs[0], None)*2)
        self.assertEqual(len(self.posts), 1)
        self.assertEqual(len(self.posts[0]), 7)
        self.assertTrue(all(not r['params'][-1] for r in self.posts[0] if r['method']=='gettxout'))

    def test_incomplete_duplicate_unknown_error(self):
        for corrupt in (lambda rows: rows[:-1], lambda rows: rows[:2]+rows[1:-1],
                        lambda rows: rows[:2]+[dict(id=-1, result=None)]+rows[3:],
                        lambda rows: rows[:2]+[dict(rows[2], error=dict(code=-5, message='absent'))]+rows[3:]):
            self.corrupt = corrupt
            self.assertRaises(RPCError, self.client.get_outputs, self.points)

    def test_no_stale_network_or_genesis(self):
        self.client.get_outputs(self.points)
        self.rules['network'] = 'xcpriv'
        self.assertRaises(NetworkError, self.client.get_outputs, self.points)
        self.rules['network'] = 'xctest2'
        self.expected['getblockhash'] = lambda h: 'ff'*32
        self.assertRaises(NetworkError, self.client.get_outputs, self.points)
        self.assertEqual(len(self.posts), 3)

    def test_stale_view_never_returns_partial_data(self):
        self.expected['getbestblockhash'] = lambda: 'ff'*32
        self.assertRaises(RPCError, self.client.get_outputs, self.points)
        self.expected['getbestblockhash'] = lambda: self.tip
        self.output['bestblock'] = 'ab'*32
        self.assertRaises(RPCError, self.client.get_outputs, self.points)

    def test_change_between_chunks(self):
        def switch():
            if len(self.posts) == 2:
                self.tip = 'ee'*32
                self.rules['tip'] = self.tip
            return self.rules
        self.expected['getxchainrules'] = switch
        self.assertRaises(RPCError, self.client.get_outputs, self.points*129)
        self.assertEqual(len(self.posts), 2)

    def test_reconnect_after_interrupted_read(self):
        with patch.object(self.client, '_post', side_effect=ConnectionError()) as outage:
            self.assertRaises(ConnectionError, self.client.get_outputs, self.points)
            outage.assert_called_once()
        self.rules['next_height'] = 3
        self.tip = self.rules['tip'] = self.output['bestblock'] = '77'*32
        self.assertEqual(self.client.get_outputs(self.points), (self.tx.outputs[0], None))

    def test_block_transaction_binding(self):
        row = self.client.get_block_txs(1)
        self.assertEqual(row['transactions'], (self.tx,))
        self.assertEqual(row['previous_hash'], self.genesis)
        self.assertEqual(row['block_hash'], self.tip)
        self.assertEqual(len(self.posts), 3)
        self.assertEqual(self.posts[-1][2]['params'], (self.tx.txid, False, self.tip))
        self.block['tx'] = ['33'*32]
        self.assertRaises(RPCError, self.client.get_block_txs, 1)

    def test_bad_block_anchor_or_count(self):
        for key, bad in [('previousblockhash', 'ce'*32), ('confirmations', -1),
                         ('nTx', 2), ('height', 2), ('hash', '01'*32)]:
            with patch.dict(self.block, {key: bad}):
                self.assertRaises(RPCError, self.client.get_block_txs, 1)
