"""临时插件身份与合成区块的交易回归。全程使用内存节点，不连接真实钱包或 RPC。"""
import secrets
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from xchain import CScript, Key, Transaction, TxInput, TxOutput, p2pqh, script_address, sha256
from xchain.protocol import Coin, Record

from chain import Chain
from claimant import Operator
from custody import seal
from market import Market, Wallet, register
from plugin import Approval, Portal
from terms import MarketError
from test_market import Node
from test_web_proof import EphemeralKey, LOCAL, TEAM, TX, account


class OfflineNode(Node):
    def get_outputs(self, points, *, include_mempool=True):
        return tuple(self.get_output(*point, include_mempool=include_mempool) for point in points)

    def credit(self, value, script):
        tx = Transaction([TxInput('31' * 32, len(self.blocks))], [TxOutput(value, script)])
        self.broadcast(tx)
        self.mine()
        return Coin.at(tx)


class Device(EphemeralKey):
    @property
    def pubkey(self):
        return self.pub

    def sign(self, digest, network='xctest2'):
        if network != 'xctest2':
            raise ValueError('测试签名器仅支持 xctest2')
        return self.key.sign(digest, TX) + b'\x41'


class PluginTradeTests(unittest.TestCase):
    origin = LOCAL
    cipher = None

    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.node = OfflineNode()
        self.chain = Chain(self.node, ':memory:', ())
        self.addCleanup(self.chain.close)
        self.worker = Operator(self.chain, Key.generate(), Path(tmp.name) / 'custody', cipher=self.cipher)
        self.addCleanup(self.worker.vault.close)
        # 公开域没有预设账户，买卖双方必须各自通过插件登录。
        guests = dict([self.register_identity()]) if self.origin in (LOCAL, TEAM) else {}
        self.market = Market(self.chain, guests, self.worker.signer.pubkey, self.worker.hold)
        self.portal = (Portal(self.market, self.node, LOCAL) if self.origin == LOCAL else
                       Portal(self.market, None, self.origin, team_home=Path(tmp.name)))
        self.devices = {}
        self.seller, self.buyer = self.login(), self.login()
        self.sale = dict(seller=self.seller, fingerprint='dataset-v1:' + sha256(b'fixture').hex(),
                         license='use', mode='bundle', delivery='key')
        self.listing = dict(self.sale, type='list', title='测试挂单', summary='摘要', level='processed',
                            tags=[], price='1000000')
        self.lid = self.execute(self.seller, self.listing, 'listing')['listingId']

    def register_identity(self):
        key = Device()

        def fund(value, purpose):
            self.assertEqual(purpose, 'registration')
            return self.node.credit(value, p2pqh(key.pub))

        wallet = Wallet('临时身份', account(key), key, fund)
        did = register(self.chain, wallet, 50_000)
        self.node.mine()
        self.chain.sync()
        return did, wallet

    def login(self):
        did, wallet = self.register_identity()
        key, refund = wallet.signer, Device()
        acct = wallet.account
        snapshot = dict(network='xctest2', walletFunding=True, status='active', did=did,
                        account=dict(keys=[k.hex() for k in acct.keys], delay=acct.delay),
                        publicKey=key.pub.hex(), refundPublicKey=refund.pub.hex(),
                        address=script_address(acct.redeem), height=self.chain.height, tip=self.chain.tip)
        prompt = self.portal.connect(snapshot)['prompt']
        self.assertEqual(prompt['params']['purpose'], 'session')
        self.assertEqual(self.portal.authorize(key.reply(prompt,self.origin)), dict(did=did))
        self.devices[did] = key, refund
        return did

    def fund_order(self, params):
        self.assertEqual(params['amount'], 1_100_000)
        acct = self.market.wallets[self.buyer].account
        key = self.devices[self.buyer][0] if self.protocol else Key.generate()
        script = acct.lock if self.protocol else p2pqh(key.pubkey)
        # Model a faucet payment. Only the requested principal and fees go to
        # the order, with ordinary change returning to the original address.
        total = params['amount'] + 50_000
        coin = self.node.credit(100 * 100_000_000 if self.origin!=LOCAL and not self.protocol else total, script)
        self.chain.sync()
        note = Record.data_hash(bytes.fromhex(params['termsHash']))
        outputs = [TxOutput(params['amount'], acct.lock)]
        if coin.value > total:
            outputs.append(TxOutput(coin.value-total,script))
        outputs.append(TxOutput(0,note.script))
        tx = Transaction([TxInput(coin.txid, coin.vout)], outputs)
        if self.protocol:
            # 只用协议日常权限，整笔交易不含普通地址输入。
            sig = key.sign(tx.sighash(0, coin.prevout, acct.redeem))
            tx = tx.with_script(0, CScript([sig, key.pub, 0, acct.redeem]))
        else:
            tx = tx.sign(0, coin.prevout, key)
        return dict(raw=tx.serialize().hex(), txid=tx.txid)

    def approve(self, did, prompt, expected):
        key, refund = self.devices[did]
        action, params = prompt['action'], prompt['params']
        if action == 'signMessage':
            self.assertEqual(params['purpose'], expected)
            return key.reply(prompt,self.origin)
        self.assertEqual((did, action), (self.buyer, expected))
        if action == 'fundOrder':
            result = self.fund_order(params)
        else:
            self.assertIn(action, ('signLock', 'signRefund'))
            tx = Transaction.parse(bytes.fromhex(params['raw']))
            prev = TxOutput(params['prevout']['amount'], bytes.fromhex(params['prevout']['script']))
            if action == 'signRefund':
                key = refund
                redeem = self.chain.payment(self.oid).redeem
                self.assertEqual(tx.outputs, (TxOutput(1_000_000, self.market.wallets[did].account.lock),))
            else:
                redeem = self.market.wallets[did].account.redeem
            digest = tx.sighash(0, prev, redeem)
            result = dict(publicKey=key.pub.hex(), signature=key.sign(digest).hex(), digest=digest.hex())
        return dict(id=prompt['id'], result=result)

    def execute(self, did, data, expected=None):
        signer = self.market.wallets[did].signer
        transfer = 'action' in data
        args = dict(op='transfer', data=data) if transfer else dict(op='submit', record=data, context={})
        if transfer and self.origin!=LOCAL:
            args['walletOrderFunding'] = True

        def invoke(receipt):
            with signer.operation(did, args, receipt):
                return self.market.transfer(did, data) if transfer else self.market.submit(did, data, {})

        if not expected:
            return invoke(None)
        with self.assertRaises(Approval) as raised:
            invoke(None)
        receipt = self.approve(did, raised.exception.prompt, expected)
        result = invoke(receipt)
        with self.assertRaises(MarketError):
            invoke(receipt)
        return result

    def transfer(self, did, action, expected=None, **values):
        return self.execute(did, dict(action=action, tradeId=self.oid, actor=did, **values), expected)

    def test_listing_revision_withdrawal_republication_and_statement(self):
        def current():
            rows = self.market.snapshot(self.buyer)['listings']
            self.assertEqual(len(rows), 1)
            return rows[0]

        first = current()
        revision = dict(self.listing, replaces=self.lid, summary='修订说明')
        updated = self.execute(self.seller, revision, 'listing')['listingId']
        self.assertEqual(current()['publishedAt'], first['publishedAt'])
        self.assertEqual(current()['id'], updated)
        withdraw = dict(type='withdraw', listingId=updated, seller=self.seller)
        self.assertEqual(self.execute(self.seller, withdraw, 'listing')['status'], 'withdrawn')
        self.assertFalse(self.market.snapshot(self.buyer)['listings'])
        new = self.execute(self.seller, self.listing, 'listing')['listingId']
        self.assertNotIn(new, (self.lid, updated))
        statement = dict(type='statement', author=self.seller, fingerprint=self.sale['fingerprint'], text='许可')
        sent = self.node.sent
        saved = self.execute(self.seller, statement, 'statement')
        note = self.market.snapshot(self.buyer)['statements'][0]
        self.assertEqual(saved, dict(status='saved', recordId=note['id']))
        self.assertTrue(note['offchain'])
        self.assertEqual(self.node.sent, sent)

    def lock_order(self):
        buy = dict(self.sale, type='buy', listingId=self.lid, buyer=self.buyer, amount=self.listing['price'])
        self.oid = self.execute(self.buyer, buy, 'buy')['orderId']
        self.secret = secrets.token_bytes(32)
        fields = dict(digest=sha256(b'cipher').hex(), secretHash=sha256(self.secret).hex(),
                      factorHash=sha256(b'factor').hex(), packageHash=sha256(b'package').hex())
        custody = self.transfer(self.seller, 'custodyKey')['custodyKey']
        envelope = seal(custody, self.oid, fields, self.secret)
        self.assertTrue(self.transfer(self.seller, 'seal', 'order', envelope=envelope, **fields)['verified'])
        self.assertTrue(self.transfer(self.buyer, 'verify', **fields)['verified'])
        funding = self.transfer(self.buyer, 'lock', 'fundOrder', **fields)
        self.assertEqual(funding['status'], 'fundingPending')
        sent = self.node.sent
        if self.origin!=LOCAL:
            # Team mode cannot mine. The order must wait for a separately
            # observed block and an independent lock approval, including retries.
            self.assertIn(funding['txId'], self.node.pool)
            self.assertEqual(self.transfer(self.buyer,'lock',**fields), funding)
            self.assertEqual(self.node.sent,sent)
            self.node.mine()
        lock = self.transfer(self.buyer, 'lock', 'signLock', **fields)
        self.assertEqual(lock['status'], 'pending')
        self.assertEqual(self.node.sent, sent + 1)
        self.assertEqual(self.chain.funding(self.oid).txid, funding['txId'])
        self.assertNotEqual(lock['txId'], funding['txId'])
        self.digest = fields['digest']

    def claim_and_review(self):
        self.node.mine(6)
        self.assertTrue(self.worker.tick())
        self.node.mine()
        self.assertEqual(self.transfer(self.buyer, 'open')['secret'], self.secret.hex())
        review = dict(type='review', author=self.buyer, tradeId=self.oid, score=5, text='已收件')
        with self.assertRaises(MarketError):
            self.execute(self.buyer, review)
        self.transfer(self.buyer, 'accept', digest=self.digest)
        sent = self.node.sent
        ref = 'review/' + self.buyer + '/' + self.oid
        status = self.chain.status
        with patch.object(self.chain, 'status', side_effect=lambda r: dict(status='pending') if r == ref else status(r)):
            with self.assertRaisesRegex(MarketError, '原链上记录'):
                self.execute(self.buyer, review)
        saved = self.execute(self.buyer, review, 'review')
        self.assertEqual(self.execute(self.buyer, review), saved)
        with self.assertRaises(MarketError):
            self.execute(self.buyer, dict(review, score=3))
        reply = dict(type='reply', author=self.seller, reviewId=saved['recordId'], text='感谢评价')
        response = self.execute(self.seller, reply, 'reply')
        note = self.market.snapshot(self.buyer)['reviews'][0]
        self.assertTrue(note['offchain'] and note['replyOffchain'])
        self.assertEqual(note['replyId'], response['recordId'])
        self.assertEqual(self.node.sent, sent)
        with self.chain.db:
            self.chain.db.execute('UPDATE orders SET opened=0 WHERE id=?', (self.oid,))
        self.assertFalse(self.market.snapshot(self.seller)['reviews'])
        self.transfer(self.buyer, 'accept', digest=self.digest)
        self.assertEqual(self.market.snapshot(self.seller)['reviews'], [note])
        with self.chain.db:
            self.chain.db.execute('UPDATE web_notes SET sig=? WHERE author=?', (b'invalid', self.buyer))
        self.assertFalse(self.market.snapshot(self.seller)['reviews'])

    def refund_after_timeout(self):
        self.node.mine(36)
        with self.assertRaises(MarketError):
            self.transfer(self.buyer, 'refund')
        self.node.mine()
        self.assertTrue(self.worker.tick())
        receipt = self.transfer(self.buyer, 'refund', 'signRefund')
        self.assertEqual(receipt['status'], 'refundPending')
        self.node.mine()
        trade = self.market.snapshot(self.buyer)['trades'][0]
        self.assertEqual((trade['id'], trade['status']), (self.oid, 'refunded'))
        self.assertFalse(trade['delivered'] or trade['secretExposed'])
        with self.assertRaises(MarketError):
            self.transfer(self.buyer, 'open')
        with self.assertRaises(MarketError):
            self.transfer(self.buyer, 'refund')

    def two_orders(self, protocol):
        self.protocol = protocol
        self.lock_order()
        self.claim_and_review()
        first = self.oid
        self.lock_order()
        self.assertNotEqual(self.oid, first)
        self.refund_after_timeout()
        self.assertEqual(self.chain.db.execute('SELECT COUNT(*) FROM order_funding').fetchone()[0], 2)

    def test_ordinary_funding_settlement_and_timeout_refund(self):
        self.two_orders(protocol=False)

    def test_protocol_funding_settlement_and_timeout_refund(self):
        self.two_orders(protocol=True)


class TeamBalanceTradeTests(PluginTradeTests):
    """Same two devices and sales on the team path, without allocations.json."""
    origin = TEAM


if __name__ == '__main__':
    unittest.main()
