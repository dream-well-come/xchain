"""Web 钱包授权回归。临时密钥、内存数据库和只读身份视图，无节点或 RPC 客户端。"""
import hashlib
import sqlite3
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA44PrivateKey
from xchain import Transaction, TxOutput, script_address, sha256
from xchain.protocol import Account, Coin, Payment
from wallet_fixture import Approval, BrowserSigner, GUEST, Intents, Portal
from terms import MarketError, commitment
from web_proof import approved, check_message


LOCAL = 'http://127.0.0.1:4179'
TEAM = 'http://127.0.0.1:4178'
BUYER, SELLER = '01' * 32, '02' * 32
WEB = b'XCHAIN-web-xctest2-msg-v1'
TX = b'XCHAIN-xctest2-tx-v1'


class EphemeralKey:
    def __init__(self):
        self.key = MLDSA44PrivateKey.generate()
        self.pub = b'\x01' + self.key.public_key().public_bytes_raw()

    def message(self, purpose, digest, origin=LOCAL, context=WEB):
        # 与扩展 protocol/check.ts、keys.ts 约定一致，独立构造前缀和摘要。
        prefix = ('xchain-web/1\0' + origin + '\0' + purpose + '\0').encode()
        return self.key.sign(hashlib.sha256(prefix + digest).digest(), context)

    def reply(self, prompt, origin=LOCAL):
        params = prompt['params']
        sig = self.message(params['purpose'], bytes.fromhex(params['digest']), origin)
        return dict(id=prompt['id'], result=dict(publicKey=self.pub.hex(), signature=sig.hex()))


def account(key):
    return Account.public(key.pub, EphemeralKey().pub, EphemeralKey().pub)


class ProofTests(unittest.TestCase):
    def test_message_binds_origin_purpose_context_digest_and_public_key(self):
        key = EphemeralKey()
        digest = commitment('order', dict(amount='1000000'))
        other = commitment('order', dict(amount='1000001'))
        sig = key.message('order', digest)
        self.assertTrue(check_message(key.pub, digest, sig, 'order', LOCAL.encode()))
        for case, pub, body, proof, purpose, origin in [
            ('origin', key.pub, digest, sig, 'order', TEAM),
            ('unlisted', key.pub, digest, key.message('order', digest, 'http://localhost:4179'),
             'order', 'http://localhost:4179'),
            ('purpose', key.pub, digest, sig, 'session', LOCAL),
            ('context', key.pub, digest, key.message('order', digest, context=TX), 'order', LOCAL),
            ('price', key.pub, other, sig, 'order', LOCAL),
            ('key', EphemeralKey().pub, digest, sig, 'order', LOCAL),
            ('prefix', b'\x02' + key.pub[1:], digest, sig, 'order', LOCAL),
            ('truncated', key.pub, digest, sig[:-1], 'order', LOCAL),
        ]:
            with self.subTest(case=case):
                self.assertFalse(check_message(pub, body, proof, purpose, origin.encode()))

    def test_web_envelope_and_legacy_record_formats_are_distinct(self):
        key, digest = EphemeralKey(), sha256(b'listing')
        raw = key.message('listing', digest)
        legacy = key.key.sign(digest, TX) + b'\x41'
        self.assertTrue(approved(key.pub, digest, legacy, 'listing'))
        self.assertFalse(check_message(key.pub, digest, legacy[:-1], 'listing', LOCAL.encode()))
        for tag, origin in [(0, LOCAL), (1, TEAM)]:
            proof = b'WEB1' + bytes([tag]) + key.message('listing', digest, origin)
            self.assertTrue(approved(key.pub, digest, proof, 'listing'))
            self.assertFalse(approved(key.pub, digest, proof, 'order'))
        for invalid in [raw, raw + b'\x41', b'WEB1\x01' + raw, b'WEB1\xff' + raw,
                        b'WEB2\x00' + raw, b'WEB1\x00' + legacy, b'WEB1\x00' + raw[:-1]]:
            self.assertFalse(approved(key.pub, digest, invalid, 'listing'))

    def test_receipt_lifetime_and_single_use(self):
        pending = Intents()
        with patch('plugin.time.monotonic', return_value=100) as clock:
            first, second = [pending.issue('signMessage', {}, 'record') for _ in range(2)]
            self.assertNotEqual(first['id'], second['id'])
            receipt = dict(id=first['id'], result={})
            with self.assertRaises(MarketError):
                pending.take(dict(receipt, extra=True))
            clock.return_value = 279.999
            self.assertEqual(pending.take(receipt), ('record', {}))
            with self.assertRaises(MarketError):
                pending.take(receipt)
            clock.return_value = 280
            with self.assertRaises(MarketError):
                pending.take(dict(id=second['id'], result={}))


class PortalTests(unittest.TestCase):
    def setUp(self):
        self.key, self.refund = EphemeralKey(), EphemeralKey()
        self.account = account(self.key)
        self.identity = SimpleNamespace(account=self.account, pending=False)
        index = SimpleNamespace(identities={BUYER: self.identity},
                                check_action=lambda *a, **kw: dict(reason='', pause=False))
        chain = SimpleNamespace(index=index, height=432, tip='03' * 32,
                                register_descriptors=lambda **kw: None, sync=lambda: None)
        db = sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        self.market = SimpleNamespace(db=db, chain=chain, operator=EphemeralKey().pub, wallets={'internal': None})
        self.portal = Portal(self.market, object(), LOCAL)
        self.snapshot = dict(network='xctest2', walletFunding=True, status='active', did=BUYER,
                             account=dict(keys=[k.hex() for k in self.account.keys], delay=self.account.delay),
                             address=script_address(self.account.redeem), publicKey=self.key.pub.hex(),
                             refundPublicKey=self.refund.pub.hex(), height=chain.height, tip=chain.tip)

    def test_connect_checks_network_tip_account_keys_and_mode(self):
        for label, change in [
            ('network', dict(network='mainnet')), ('tip', dict(tip='ff' * 32)),
            ('height', dict(height=433)), ('funding', dict(walletFunding=1)),
            ('inactive', dict(status='recovering')), ('address', dict(address='')),
            ('signer', dict(publicKey=self.refund.pub.hex())),
            ('refund', dict(refundPublicKey=self.key.pub.hex())),
        ]:
            with self.subTest(case=label), self.assertRaises(MarketError):
                self.portal.connect(self.snapshot | change)
        for lab, origin in [(object(), TEAM), (None, LOCAL), (object(), 'http://localhost:4179')]:
            with self.subTest(origin=origin), self.assertRaises(MarketError):
                Portal(self.market, lab, origin)
        team = Portal(self.market, None, TEAM)
        with self.assertRaises(MarketError):
            team.connect(dict(self.snapshot, status='unregistered', did=None))
        self.assertFalse(self.portal.sessions.pending)

    def test_session_requires_fresh_challenge_and_matching_identity(self):
        a, b = [self.portal.connect(self.snapshot)['prompt'] for _ in range(2)]
        self.assertEqual((a['action'], a['params']['purpose']), ('signMessage', 'session'))
        self.assertNotEqual(a['params']['digest'], b['params']['digest'])
        receipt = self.key.reply(a)
        with self.assertRaises(MarketError):
            self.portal.authorize(dict(receipt, id=b['id']))
        for key, origin in [(self.refund, LOCAL), (self.key, TEAM)]:
            prompt = self.portal.connect(self.snapshot)['prompt']
            with self.assertRaises(MarketError):
                self.portal.authorize(key.reply(prompt, origin))
        self.assertNotIn(BUYER, self.market.wallets)
        self.assertEqual(self.portal.authorize(receipt), dict(did=BUYER))
        self.assertEqual(self.market.wallets[BUYER].signer.refund.pubkey, self.refund.pub)
        with self.assertRaises(MarketError):
            self.portal.authorize(receipt)

    def test_expired_login_and_changed_refund_key_do_not_replace_session(self):
        with patch('plugin.time.monotonic', return_value=101) as clock:
            prompt = self.portal.connect(self.snapshot)['prompt']
            reply = self.key.reply(prompt)
            clock.return_value = 281
            with self.assertRaises(MarketError):
                self.portal.authorize(reply)
        self.assertNotIn(BUYER, self.market.wallets)
        active = self.portal.connect(self.snapshot)['prompt']
        self.portal.authorize(self.key.reply(active))
        existing = self.market.wallets[BUYER]
        updated = dict(self.snapshot, refundPublicKey=EphemeralKey().pub.hex())
        with self.assertRaises(MarketError):
            self.portal.authorize(self.key.reply(self.portal.connect(updated)['prompt']))
        self.assertIs(self.market.wallets[BUYER], existing)

    def test_team_allows_known_identity_but_blocks_test_funds_and_order_funding(self):
        team = Portal(self.market, None, TEAM)
        self.market.snapshot = lambda did: dict(did=did, identities=[dict(did='internal')],
                                                trades=['private'], pendingRecords=['pending'], chain={})
        guest = team.snapshot(GUEST)
        self.assertEqual([i['did'] for i in guest['identities']], [GUEST])
        self.assertEqual((guest['trades'], guest['pendingRecords']), ([], []))
        prompt = team.connect(self.snapshot)['prompt']
        self.assertEqual(team.authorize(self.key.reply(prompt, TEAM)), dict(did=BUYER))
        state = team.snapshot(BUYER)['chain']
        self.assertTrue(state['plugin'] and state['team'])
        self.assertFalse(state['guest'] or state['isolated'])
        with self.assertRaises(MarketError):
            team.allocate(self.account, self.key.pub)
        signer = self.market.wallets[BUYER].signer
        with signer.operation(BUYER, dict(action='lock'), None), self.assertRaises(MarketError):
            signer.funding(self.market, dict(buyer=BUYER), 1_100_000)
        self.assertFalse(team.actions.pending)

    def test_recovery_between_challenge_and_response_blocks_login(self):
        prompt = self.portal.connect(self.snapshot)['prompt']
        self.identity.pending = True
        with self.assertRaises(MarketError):
            self.portal.authorize(self.key.reply(prompt))
        self.assertNotIn(BUYER, self.market.wallets)

    def test_listing_approval_cannot_move_across_identity_amount_or_operation(self):
        signer = BrowserSigner(self.portal, self.key.pub, self.refund.pub)
        args = dict(type='list', seller=BUYER, price='1000000')
        digest = commitment('listing', args)

        def attempt(did=BUYER, fields=args, purpose='listing', reply=None):
            with signer.operation(did, fields, reply):
                return signer.message(purpose, digest)

        def request():
            with self.assertRaises(Approval) as raised:
                attempt()
            return self.key.reply(raised.exception.prompt)

        for change in [dict(did=SELLER), dict(fields=dict(args, price='1000001')), dict(purpose='order')]:
            reply = request()
            with self.subTest(change=change), self.assertRaises(MarketError):
                attempt(**change, reply=reply)
            with self.assertRaises(MarketError):
                attempt(reply=reply)
        reply = request()
        proof = attempt(fields=dict(reversed(list(args.items()))), reply=reply)
        self.assertTrue(approved(self.key.pub, digest, proof, 'listing'))
        self.assertIsNone(signer.intent)
        with self.assertRaises(MarketError):
            attempt(reply=reply)

    def test_lock_and_refund_approvals_bind_amount_and_key_and_are_consumed(self):
        signer = BrowserSigner(self.portal, self.key.pub, self.refund.pub)
        seller = account(EphemeralKey())
        self.market.wallets.update({BUYER: SimpleNamespace(account=self.account),
                                    SELLER: SimpleNamespace(account=seller)})
        order = dict(buyer=BUYER, seller=SELLER, commission='0', amount='1000000')
        payment = Payment(433, sha256(b'claim'), sha256(self.refund.pub), self.account.lock,
                          sha256(b'secret'), (TxOutput(1_000_000, seller.lock),), 50_000)
        for refund in (False, True):
            action, key, adapter, redeem = (('signRefund', self.refund, signer.refund, payment.redeem)
                                            if refund else ('signLock', self.key, signer, self.account.redeem))
            coin = Coin('04' * 32, 0, payment.output if refund else TxOutput(1_100_000, self.account.lock))
            args = dict(action=action)
            for tamper in (True, False):
                with self.subTest(action=action, tamper=tamper):
                    with self.assertRaises(Approval) as raised, signer.operation(BUYER, args, None):
                        signer.payment(self.market, order, payment, coin, refund=refund)
                    prompt = raised.exception.prompt
                    self.assertEqual(prompt['action'], action)
                    self.assertEqual(prompt['params']['payment']['amount'], 1_000_000)
                    tx = Transaction.parse(bytes.fromhex(prompt['params']['raw']))
                    digest = tx.sighash(0, coin.prevout, redeem)
                    # 签署被改动的输出，但回传原摘要，应由服务端重新验签并拒绝。
                    if tamper:
                        outputs = (TxOutput(tx.outputs[0].amount + 1, tx.outputs[0].script), *tx.outputs[1:])
                        tx = Transaction(tx.inputs, outputs, locktime=tx.locktime, expiry=tx.expiry)
                    sig = key.key.sign(tx.sighash(0, coin.prevout, redeem), TX) + b'\x41'
                    result = dict(publicKey=key.pub.hex(), digest=digest.hex(), signature=sig.hex())
                    with signer.operation(BUYER, args, dict(id=prompt['id'], result=result)):
                        if tamper:
                            with self.assertRaises(MarketError):
                                signer.payment(self.market, order, payment, coin, refund=refund)
                        else:
                            signer.payment(self.market, order, payment, coin, refund=refund)
                            self.assertEqual(adapter.sign(digest), sig)
                        with self.assertRaises(MarketError):
                            adapter.sign(digest)
                    self.assertIsNone(signer.prepared)
                    self.assertIsNone(signer.refund.prepared)


if __name__ == '__main__':
    unittest.main()
