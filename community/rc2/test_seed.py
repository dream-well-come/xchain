"""独立 HTTPS 站点与团队插件回归。临时签名器、模拟区块，不访问用户资料或网络。"""
from contextlib import closing
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from xchain import p2pqh, script_address, sha256, verify
import test_plugin_trade as trades
from chain import Chain
from market import Market, Wallet
from plugin import GUEST, Portal, describe
from server.protocol import Request
from terms import approved, MarketError
from web_proof import team_origin, valid_port

from suite import TEAM
if not (TEAM/'seed.py').is_file():
    raise unittest.SkipTest('HTTPS 站点测试需要服务器版 scripts/team/seed.py')
sys.path.insert(0, str(TEAM))
import seed

SITE = 'https://seed.example.org'
OTHER = 'https://other.example.org'


class HTTPSMarketTests(trades.TeamBalanceTradeTests):
    origin = SITE

    def setUp(self):
        self.enterContext(patch.dict(os.environ, WEB3AI_PUBLIC_ORIGIN=SITE))
        self.cipher = AESGCM(os.urandom(32))
        super().setUp()

    def register_identity(self):
        # First login follows the browser flow, including the registration
        # transaction approved by the wallet's independent Request parser.
        key, refund = trades.Device(), trades.Device()
        acct = trades.account(key)
        self.node.credit(150_000, p2pqh(key.pub))
        self.chain.sync()
        description = dict(account=describe(acct), publicKey=key.pub.hex(), refundPublicKey=refund.pub.hex())
        info = dict(**description, network='xctest2', walletFunding=True, did=None, status='unregistered',
                    address=script_address(acct.redeem), height=self.chain.height, tip=self.chain.tip)
        before = self.chain.accounts
        prompt = self.portal.connect(info)['prompt']
        with self.assertRaises(MarketError):
            self.portal.authorize(key.reply(prompt, OTHER))
        self.assertEqual(self.chain.accounts, before)
        prompt = self.portal.connect(info)['prompt']
        tx = self.portal.authorize(key.reply(prompt, SITE))['prompt']
        self.assertEqual(tx['action'], 'connect')
        request = Request(dict(**description, action='connect', params=tx['params']), False)
        result = dict(publicKey=key.pub.hex(), signature=key.sign(request.digest).hex(), digest=request.digest.hex())
        receipt = dict(id=tx['id'], result=result)
        outcome = self.portal.authorize(receipt)
        self.assertTrue(outcome['pending'])
        with self.assertRaises(MarketError):
            self.portal.authorize(receipt)
        self.assertNotIn(outcome['txId'], self.market.wallets)
        self.node.mine()
        self.chain.sync()
        return outcome['txId'], Wallet('临时身份', acct, key, None)

    def test_guest_and_signature_scope(self):
        self.assertIsNone(self.portal.guest)
        view = self.portal.snapshot(GUEST)
        self.assertTrue(view['chain']['guest'] and view['chain']['team'])
        self.assertEqual(view['trades'], [])
        self.assertEqual([row['id'] for row in view['listings']], [self.lid])
        key = self.devices[self.seller][0]
        digest = sha256(b'scope')
        signature = b'WEB1\x02' + key.message('order', digest, SITE)
        self.assertTrue(approved(key.pub, digest, signature, 'order'))
        self.assertFalse(approved(key.pub, digest, signature, 'buy'))
        self.assertFalse(approved(key.pub, digest, key.sign(digest), 'order'))
        self.assertFalse(approved(key.pub, digest, b'WEB1\x01'+key.message('order', digest, trades.TEAM), 'order'))
        with patch.dict(os.environ, WEB3AI_PUBLIC_ORIGIN=OTHER):
            self.assertFalse(approved(key.pub, digest, signature, 'order'))
            self.assertEqual(self.portal.snapshot(GUEST)['listings'], [])

    def test_checkout_requires_wallet_funding_and_hides_pending_order_from_guests(self):
        self.protocol = False
        fields = self.prepare_order()
        data = dict(action='lock', tradeId=self.oid, actor=self.buyer, **fields)
        signer = self.market.wallets[self.buyer].signer
        sent = self.node.sent
        with signer.operation(self.buyer, dict(op='transfer', data=data), None), self.assertRaisesRegex(MarketError, '本站钱包'):
            self.market.transfer(self.buyer, data)
        self.assertEqual(self.node.sent, sent)
        funding = self.transfer(self.buyer, 'lock', 'fundOrder', **fields)
        self.assertEqual(funding['status'], 'fundingPending')
        guest = self.portal.snapshot(GUEST)
        self.assertEqual((guest['trades'], guest['pendingRecords']), ([], []))
        for private in (self.oid, funding['txId'], 'lockPlan'):
            self.assertNotIn(private, str(guest))

    def test_guests_only_see_aggregate_after_unaccepted_reviews_open(self):
        buyer, seller = self.settle_without_acceptance()
        for did, review, counted in ((self.buyer, buyer, 0), (self.seller, seller, 1)):
            self.execute(did, review, 'review')
            guest = self.portal.snapshot(GUEST)
            self.assertEqual(guest['listings'][0]['productRating']['counted'], counted)
            self.assertEqual((guest['reviews'], guest['trades']), ([], []))
            for private in (buyer['text'], seller['text'], 'reviewUntil'):
                self.assertNotIn(private, str(guest))

    def test_external_did_needs_proof_before_descriptor_replay(self):
        # The identity exists on the chain, but this installation never saw the wallet.
        chain = Chain(self.node, ':memory:', ())
        self.addCleanup(chain.close)
        market = Market(chain, {}, self.worker.signer.pubkey, self.worker.hold)
        portal = Portal(market, None, SITE, team_home=self.portal.team_home)
        self.assertEqual([i['did'] for i in portal.snapshot(GUEST)['identities']], [GUEST])
        key, refund = self.devices[self.seller]
        acct = self.market.wallets[self.seller].account
        data = dict(account=describe(acct), network='xctest2', publicKey=key.pub.hex(), walletFunding=True,
                    refundPublicKey=refund.pub.hex(), did=self.seller, status='active',
                    address=script_address(acct.redeem), height=chain.height, tip=chain.tip)
        invalid = portal.connect(data)['prompt']
        with self.assertRaises(MarketError):
            portal.authorize(key.reply(invalid, OTHER))
        self.assertFalse(chain.accounts or market.wallets)
        prompt = portal.connect(data)['prompt']
        receipt = key.reply(prompt, SITE)
        self.assertEqual(portal.authorize(receipt), dict(did=self.seller))
        self.assertIn(acct, chain.accounts)
        with self.assertRaises(MarketError):
            portal.authorize(receipt)

    def test_custody_is_encrypted_and_bound_to_the_order(self):
        self.protocol = False
        self.lock_order()
        row = self.worker.vault.execute('SELECT * FROM custody WHERE id=?', (self.oid,)).fetchone()
        oid, sealed, sig, digest = row
        self.assertIsNone(sig)
        self.assertEqual(digest, sha256(self.secret))
        self.assertNotIn(self.secret, sealed)
        self.assertNotIn(self.seller.encode(), sealed)
        self.assertEqual(self.worker._unpack(*row)[2], self.secret)
        with self.assertRaises(InvalidTag):
            self.worker._unpack('ab'*32, sealed, sig, digest)
        with self.assertRaises(InvalidTag):
            self.worker._unpack(oid, sealed[:-1]+bytes([sealed[-1]^1]), sig, digest)
        with self.assertRaises(MarketError):
            self.worker._unpack(oid, sealed, sig, os.urandom(32))


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        work = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.market, self.claim = work / 'market', work / 'claim'
        self.enterContext(patch.dict(os.environ, WEB3AI_PUBLIC_ORIGIN=SITE, WEB3AI_PLUGIN='team',
                                     PORT='8412', WEB3AI_LITE_HOME=str(self.market),
                                     WEB3AI_CLAIM_HOME=str(self.claim)))
        self.enterContext(patch.object(seed.resource, 'setrlimit'))
        self.addCleanup(os.umask, os.umask(0o077))

    def test_private_initialization_and_restart(self):
        seed.configure(initialize=True)
        root, signer, storage, cipher = seed.configure(claim=True)
        self.assertEqual((root, storage), (self.market, self.claim / 'operator.db'))
        self.assertTrue(verify(signer.pubkey, b'0'*32, signer.sign(b'0'*32)))
        with self.assertRaises(MarketError):
            signer.sign(b'0'*32, 'main')
        with self.assertRaises(MarketError):
            seed.configure(initialize=True)
        self.assertEqual(signer.pubkey, seed.configure(claim=True)[1].pubkey)
        with self.assertRaises(MarketError):
            seed.configure()  # private path must be absent from the web service
        del os.environ['WEB3AI_CLAIM_HOME']
        self.assertEqual(seed.configure(), (root, signer.pubkey))
        os.environ['WEB3AI_PUBLIC_ORIGIN'] = OTHER
        with self.assertRaises(MarketError):
            seed.configure()

    def test_reject_nested_and_permissive_or_linked_paths(self):
        with patch.dict(os.environ, WEB3AI_CLAIM_HOME=str(self.market / 'subdir')):
            with self.assertRaises(MarketError):
                seed.configure(initialize=True)
        self.market.chmod(0o755)
        with self.assertRaises(MarketError):
            seed.configure(initialize=True)
        self.claim.symlink_to(self.market)
        with self.assertRaises(MarketError):
            seed.configure(initialize=True)

    def test_wrong_storage_key_and_wrong_chain_database_fail_closed(self):
        seed.configure(initialize=True)
        key = self.claim / 'claim.key'
        key.write_bytes(key.read_bytes()[:32] + os.urandom(32))
        with self.assertRaises(MarketError):
            seed.configure(claim=True)
        del os.environ['WEB3AI_CLAIM_HOME']
        with closing(sqlite3.connect(self.market / 'chain.db')) as db, db:
            db.execute('UPDATE seed_scope SET origin=?', (OTHER,))
        with self.assertRaises(MarketError):
            seed.configure()

    def test_exact_origins_and_port(self):
        self.assertEqual(team_origin(), SITE.encode())
        self.assertTrue(valid_port())
        for bad in ('http://seed.example.org', SITE+'/', SITE+':443', SITE+'?a', 'https://127.0.0.1',
                    'https://*.example.org','https://a@b.example','https://x.localhost',SITE.upper(),
                    'https://faucet.xchain-team.workers.dev'):
            with self.subTest(bad=bad), patch.dict(os.environ, WEB3AI_PUBLIC_ORIGIN=bad), self.assertRaises(ValueError):
                team_origin()
        for port in ('', '08000','1023','65536','8000 '):
            with patch.dict(os.environ, PORT=port):
                self.assertFalse(valid_port())

    def test_follower_checks_anchor_and_tip_before_submission(self):
        cookie = self.market.parent / '.cookie'
        cookie.write_text('fixture')
        with patch.dict(os.environ, WEB3AI_FOLLOWER_COOKIE=str(cookie)), patch.object(seed, 'TeamReader') as reader:
            node = seed.transport()
            api = reader.return_value
            api.rules.return_value = dict(next_height=2074, tip='ab'*32)
            api.call.side_effect = [seed.ANCHOR, 'ab'*32, seed.ANCHOR, 'cc'*32, 'dd'*32]
            self.assertEqual(node.rules()['tip'], 'ab'*32)
            with self.assertRaises(MarketError):
                node.rules()
            with patch.object(seed.Client, 'call') as rpc:
                with self.assertRaises(MarketError):
                    node.call('sendrawtransaction', '00')
                rpc.assert_not_called()
            cookie.chmod(0o644)
            with self.assertRaises(MarketError):
                seed.transport()
