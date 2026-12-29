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
from wallet_fixture import Approval, GUEST, Portal, describe
from terms import MarketError, canonical, commitment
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

    def prepare_order(self):
        buy = dict(self.sale, type='buy', listingId=self.lid, buyer=self.buyer, amount=self.listing['price'])
        self.oid = self.execute(self.buyer, buy, 'buy')['orderId']
        self.secret = secrets.token_bytes(32)
        fields = dict(digest=sha256(b'cipher').hex(), secretHash=sha256(self.secret).hex(),
                      factorHash=sha256(b'factor').hex(), packageHash=sha256(b'package').hex())
        custody = self.transfer(self.seller, 'custodyKey')['custodyKey']
        envelope = seal(custody, self.oid, fields, self.secret)
        self.assertTrue(self.transfer(self.seller, 'seal', 'order', envelope=envelope, **fields)['verified'])
        self.assertTrue(self.transfer(self.buyer, 'verify', **fields)['verified'])
        return fields

    def fund_pending_order(self):
        fields = self.prepare_order()
        funding = self.transfer(self.buyer, 'lock', 'fundOrder', **fields)
        self.assertEqual(funding['status'], 'fundingPending')
        return fields, funding

    def lock_order(self):
        fields, funding = self.fund_pending_order()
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

    def receive(self):
        self.node.mine(6)
        self.assertTrue(self.worker.tick())
        self.node.mine()
        self.assertEqual(self.transfer(self.buyer, 'open')['secret'], self.secret.hex())
        review = dict(type='review', author=self.buyer, tradeId=self.oid, score=5, text='已收件')
        with self.assertRaises(MarketError):
            self.execute(self.buyer, review)
        self.transfer(self.buyer, 'accept', digest=self.digest)
        return review

    def claim_and_review(self):
        review = dict(self.receive(), productScore=4)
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
        own = self.market.snapshot(self.buyer)
        other = self.market.snapshot(self.seller)
        until = own['reviews'][0]['pendingUntil']
        for state in (own, other):
            trade = state['trades'][0]
            self.assertEqual((trade['reviewUntil'], trade['reviewClosed']), (until, False))
            self.assertEqual(state['listings'][0]['productRating']['reviews'], 0)
            self.assertFalse(any(i['reputation']['reviews'] for i in state['identities']))
        self.assertFalse(other['reviews'])
        self.assertNotIn(saved['recordId'], str(other))
        self.assertNotIn(review['text'], str(other))
        with self.assertRaises(MarketError):
            self.execute(self.seller, reply)
        seller = dict(type='review', author=self.seller, tradeId=self.oid, score=3, text='沟通顺畅')
        self.execute(self.seller, seller, 'review')
        response = self.execute(self.seller, reply, 'reply')
        self.assertEqual(self.execute(self.seller, reply), response)
        with self.assertRaises(MarketError):
            self.execute(self.seller, dict(reply, text='重复回复'))
        state = self.market.snapshot(self.buyer)
        self.assertTrue(state['trades'][0]['reviewClosed'])
        self.assertEqual(state['listings'][0]['productRating']['reviews'], 1)
        self.assertEqual(len(state['reviews']), 2)
        self.assertFalse(any('pendingUntil' in r for r in state['reviews']))
        note = next(r for r in state['reviews'] if r['author']==self.buyer)
        self.assertEqual(note['productScore'], 4)
        self.assertTrue(note['offchain'] and note['replyOffchain'])
        self.assertEqual(note['replyId'], response['recordId'])
        self.assertEqual(self.portal.snapshot(GUEST)['reviews'], [])
        self.assertEqual(self.node.sent, sent)
        with self.chain.db:
            self.chain.db.execute('UPDATE orders SET opened=0 WHERE id=?', (self.oid,))
        self.assertFalse(self.market.snapshot(self.seller)['reviews'])
        self.transfer(self.buyer, 'accept', digest=self.digest)
        self.assertEqual(self.market.snapshot(self.seller)['reviews'], state['reviews'])
        with self.chain.db:
            self.chain.db.execute('UPDATE review_windows SET due=?', ('invalid',))
        suppressed = self.market.snapshot(self.seller)
        self.assertFalse(suppressed['reviews'])
        self.assertNotIn(response['recordId'], str(suppressed))
        self.assertEqual(suppressed['listings'][0]['productRating']['reviews'], 0)
        with self.chain.db:
            self.chain.db.execute('UPDATE review_windows SET due=?', (until,))
            self.chain.db.execute('UPDATE web_notes SET sig=? WHERE author=?', (b'invalid', self.buyer))
        self.assertEqual([r['author'] for r in self.market.snapshot(self.seller)['reviews']], [self.seller])

    def settle_without_acceptance(self):
        self.protocol = True
        self.lock_order()
        self.node.mine(6)
        self.assertTrue(self.worker.tick())
        self.node.mine()
        state = self.market.snapshot(self.buyer)['trades'][0]
        self.assertEqual((state['status'],state['settlement'],state['delivered']), ('confirmed','claimed',False))
        buyer = dict(type='review', author=self.buyer, tradeId=self.oid, score=2,
                     productScore=1, text='文件无法打开', unaccepted=True)
        seller = dict(type='review', author=self.seller, tradeId=self.oid, score=4,
                      text='已联系买家', unaccepted=True)
        return buyer, seller

    def test_unaccepted_buyer_starts_blind_review_without_signing_for_delivery(self):
        buyer, seller = self.settle_without_acceptance()
        sent = self.node.sent
        with self.assertRaisesRegex(MarketError, '买家先'):
            self.execute(self.seller, seller)
        for forged in (False, None, 1, 'true'):
            with self.subTest(forged=forged), self.assertRaisesRegex(MarketError, '签收'):
                self.execute(self.buyer, dict(buyer, unaccepted=forged))
        with self.assertRaises(Approval):
            self.execute(self.buyer, buyer)
        self.assertNotIn('reviewUntil', self.market.snapshot(self.seller)['trades'][0])
        saved = self.execute(self.buyer, buyer, 'review')
        state = self.market.snapshot(self.seller)
        trade = state['trades'][0]
        body = dict(schema='community/blind-review/1',record=buyer,parent=trade['txId'])
        self.assertEqual(saved['recordId'], commitment('review',body).hex())
        self.assertFalse(state['reviews'])
        self.assertNotIn(buyer['text'], str(state))
        self.assertFalse(trade['reviewClosed'] or trade['delivered'])
        self.assertEqual(state['listings'][0]['productRating']['counted'],0)
        own = self.market.snapshot(self.buyer)['reviews'][0]
        self.assertIs(own['unaccepted'],True)
        self.assertEqual(own['pendingUntil'],trade['reviewUntil'])
        reply = dict(type='reply',author=self.seller,reviewId=saved['recordId'],text='正在跟进')
        with self.assertRaises(MarketError):
            self.execute(self.seller, reply)
        with self.assertRaisesRegex(MarketError,'仅买家'):
            self.execute(self.seller, dict(seller, productScore=1))
        self.execute(self.seller, seller, 'review')
        self.execute(self.seller, reply, 'reply')
        state = self.market.snapshot(self.buyer)
        self.assertFalse(state['trades'][0]['delivered'])
        self.assertTrue(state['trades'][0]['reviewClosed'])
        self.assertEqual(len(state['reviews']),2)
        self.assertTrue(all(r['unaccepted'] is True and 'pendingUntil' not in r for r in state['reviews']))
        self.assertEqual(state['listings'][0]['productRating']['counted'],1)
        ratings = {i['did']:i['reputation'] for i in state['identities']}
        self.assertEqual(ratings[self.seller]['seller']['counted'],1)
        self.assertEqual(ratings[self.buyer]['buyer']['counted'],1)
        self.assertEqual(self.node.sent, sent)
        self.transfer(self.buyer, 'accept', digest=self.digest)
        after = self.market.snapshot(self.seller)
        self.assertTrue(after['trades'][0]['delivered'])
        self.assertEqual(after['reviews'], state['reviews'])
        self.assertEqual(self.execute(self.buyer, buyer), saved)
        self.node.blocks.popitem()
        detached = self.market.snapshot(self.buyer)
        self.assertFalse(detached['reviews'])
        self.assertFalse(any(i['reputation']['counted'] for i in detached['identities']))

    def test_unaccepted_signature_cannot_cross_acceptance(self):
        buyer, seller = self.settle_without_acceptance()
        with self.assertRaises(Approval) as raised:
            self.execute(self.buyer, buyer)
        receipt = self.approve(self.buyer, raised.exception.prompt, 'review')
        self.transfer(self.buyer, 'accept', digest=self.digest)
        signer = self.market.wallets[self.buyer].signer
        args = dict(op='submit', record=buyer, context={})
        with signer.operation(self.buyer,args,receipt), self.assertRaisesRegex(MarketError,'签收'):
            self.market.submit(self.buyer,buyer,{})
        with self.assertRaisesRegex(MarketError,'签收'):
            self.execute(self.seller, seller)
        self.assertNotIn('reviewUntil', self.market.snapshot(self.buyer)['trades'][0])
        del seller['unaccepted']
        self.execute(self.seller, seller, 'review')
        self.assertNotIn('unaccepted', self.market.snapshot(self.seller)['reviews'][0])

    def test_unaccepted_review_deadline_and_tampered_marker(self):
        buyer, seller = self.settle_without_acceptance()
        saved = self.execute(self.buyer, buyer, 'review')
        trade = self.market.snapshot(self.seller)['trades'][0]
        raw = self.chain.db.execute('SELECT body FROM web_notes WHERE author=?',(self.buyer,)).fetchone()[0]
        forged = dict(schema='community/blind-review/1',record=dict(buyer,unaccepted=False),parent=trade['txId'])
        with self.chain.db:
            self.chain.db.execute('UPDATE web_notes SET body=? WHERE author=?',(canonical(forged),self.buyer))
        self.assertNotIn('reviewUntil', self.market.snapshot(self.seller)['trades'][0])
        with self.assertRaisesRegex(MarketError,'买家先'):
            self.execute(self.seller,seller)
        with self.chain.db:
            self.chain.db.execute('UPDATE web_notes SET body=? WHERE author=?',(raw,self.buyer))
        with patch('market._now_ms',return_value=trade['reviewUntil']):
            with self.assertRaisesRegex(MarketError,'揭晓'):
                self.execute(self.seller, seller)
            note = self.market.snapshot(self.seller)['reviews'][0]
            self.assertEqual(note['id'],saved['recordId'])
            self.assertIs(note['unaccepted'],True)
            self.assertNotIn('pendingUntil',note)
            self.execute(self.seller,dict(type='reply',author=self.seller,reviewId=note['id'],text='跟进'), 'reply')
        self.assertFalse(self.market.snapshot(self.buyer)['trades'][0]['delivered'])

    def test_blind_deadline_signature_restart_and_rewind(self):
        self.protocol = True
        self.lock_order()
        review = dict(self.receive(), productScore=1)
        seller = dict(type='review', author=self.seller, tradeId=self.oid, score=2, text='沟通')
        for bad in (0, 6, 1.5, True, '3', None):
            with self.subTest(bad=bad), self.assertRaisesRegex(MarketError, '商品评分'):
                self.execute(self.buyer, dict(review, productScore=bad))
        with self.assertRaisesRegex(MarketError, '仅买家'):
            self.execute(self.seller, dict(seller, productScore=3))
        outsider = self.login()
        with self.assertRaises(MarketError):
            self.execute(outsider, dict(seller, author=outsider))
        first = 1_800_000_000_245
        due = first + 604_800_000
        with patch('market._now_ms', return_value=first) as clock:
            with self.assertRaises(Approval):
                self.execute(self.buyer, review)
            self.assertNotIn('reviewUntil', self.market.snapshot(self.seller)['trades'][0])
            saved = self.execute(self.buyer, review, 'review')
            trade = self.market.snapshot(self.buyer)['trades'][0]
            self.assertEqual(trade['reviewUntil'], due)
            body = dict(schema='community/blind-review/1', record=review, parent=trade['txId'])
            self.assertEqual(saved['recordId'], commitment('review', body).hex())
            with self.chain.db:
                forged = dict(body, record=dict(review, productScore=5))
                self.chain.db.execute('UPDATE web_notes SET body=?', (canonical(forged),))
            self.assertFalse(self.market.snapshot(self.buyer)['reviews'])
            with self.chain.db:
                self.chain.db.execute('UPDATE web_notes SET body=?', (canonical(body),))
            clock.return_value = due - 1
            restarted = Market(self.chain, self.market.wallets, self.worker.signer.pubkey, self.worker.hold)
            self.assertEqual(restarted.snapshot(self.buyer)['reviews'][0]['pendingUntil'], due)
            other = restarted.snapshot(outsider)
            self.assertFalse(other['reviews'])
            self.assertNotIn('reviewUntil', other['trades'][0])
            self.assertFalse(restarted.snapshot(self.seller)['reviews'])
            with self.assertRaises(Approval) as prompt:
                self.execute(self.seller, seller)
            receipt = self.approve(self.seller, prompt.exception.prompt, 'review')
            args = dict(op='submit', record=seller, context={})
            with self.market.wallets[self.seller].signer.operation(self.seller, args, receipt):
                # 在读取快照与事务提交之间到期，不能凭先前的弹窗补评。
                with patch('market._now_ms', side_effect=[due-1,due]), self.assertRaisesRegex(MarketError,'补评'):
                    self.market.submit(self.seller, seller, {})
            clock.return_value = due
            public = restarted.snapshot(self.seller)
            self.assertTrue(public['trades'][0]['reviewClosed'])
            self.assertNotIn('pendingUntil', public['reviews'][0])
            self.assertEqual(restarted.snapshot(outsider)['reviews'], public['reviews'])
            self.assertEqual(self.execute(self.buyer, review), saved)
            clock.return_value = due - 1
            with self.assertRaisesRegex(MarketError, '补评'):
                self.execute(self.seller, seller)
            reply = dict(type='reply', author=self.seller, reviewId=saved['recordId'], text='已收到')
            self.execute(self.seller, reply, 'reply')
            # 先移除第三方登记块，再移除领取块，评价、回复和商品评分均应随原成交失效。
            while self.chain.height >= trade['height']:
                self.node.blocks.popitem()
                self.chain.sync()
            missing = restarted.snapshot(self.seller)
            self.assertFalse(missing['reviews'])
            self.assertNotIn('productRating', missing['listings'][0])

    def test_missing_timer_never_leaks_or_restarts_a_blind_review(self):
        self.protocol = False
        self.lock_order()
        buyer = self.receive()
        seller = dict(type='review', author=self.seller, tradeId=self.oid, score=4, text='已完成')
        self.execute(self.seller, seller, 'review')
        self.assertFalse(self.market.snapshot(self.buyer)['reviews'])
        with self.chain.db:
            self.chain.db.execute('DELETE FROM review_windows')
        self.assertFalse(self.market.snapshot(self.buyer)['reviews'])
        with self.assertRaises(MarketError):
            self.execute(self.buyer, buyer)
        self.assertFalse(self.chain.db.execute('SELECT 1 FROM review_windows').fetchone())

    def test_old_public_review_stays_public(self):
        self.protocol = False
        self.lock_order()
        buyer = self.receive()
        seller = dict(type='review', author=self.seller, tradeId=self.oid, score=4, text='已完成')
        # 直接构造升级前的真实钱包签名与原始库记录。
        trade = self.market.snapshot(self.seller)['trades'][0]
        body = dict(schema='community/note/1', record=seller, parent=trade['txId'])
        key = self.devices[self.seller][0]
        tag = 0 if self.origin == LOCAL else 1 if self.origin == TEAM else 2
        sig = b'WEB1' + bytes([tag]) + key.message('review', commitment('review', body), self.origin)
        with self.chain.db:
            self.chain.db.execute('INSERT INTO web_notes VALUES (?,?,?,?)',
                ('review/'+self.seller+'/'+self.oid, self.seller, canonical(body), sig))
            self.chain.db.execute('DROP TABLE review_windows')
        self.market = Market(self.chain, self.market.wallets, self.worker.signer.pubkey, self.worker.hold)
        state = self.market.snapshot(self.buyer)
        self.assertNotIn('reviewUntil', state['trades'][0])
        self.assertEqual(state['reviews'][0]['text'], seller['text'])
        self.execute(self.buyer, buyer, 'review')
        self.assertEqual(len(self.market.snapshot(self.seller)['reviews']), 2)

    def refund_after_timeout(self):
        self.node.mine(36)
        receipt = self.transfer(self.buyer, 'refundTicket')
        self.assertEqual(receipt['lockTxId'],
                         next(t['lockTxId'] for t in self.market.snapshot(self.buyer)['trades'] if t['id']==self.oid))
        for did, item in zip((self.buyer, self.seller), receipt['accounts'], strict=True):
            account = self.market.wallets[did].account
            self.assertEqual(item, dict(keys=[v.hex() for v in account.keys], delay=account.delay))
        with self.assertRaises(MarketError):
            self.transfer(self.seller, 'refundTicket')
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

    def test_funding_plan_matches_lock_and_keeps_legacy_wallet_params(self):
        self.protocol = False
        with patch.object(self, 'approve', wraps=self.approve) as approve:
            self.lock_order()
        funding, lock = [c.args[1] for c in approve.call_args_list if c.args[2] in ('fundOrder','signLock')]
        self.assertEqual(set(lock), {'id','action','params'})
        terms = self.portal.snapshot(self.buyer)['trades'][0]['termsHash']
        self.assertEqual(funding['params'], dict(termsHash=terms, amount=1_100_000))
        self.assertEqual(lock['params']['termsHash'], terms)
        if self.origin==LOCAL:
            self.assertEqual(set(funding), {'id','action','params'})
            return
        self.assertEqual(set(funding), {'id','action','params','lockPlan'})
        payment = dict(claimant=sha256(self.worker.signer.pubkey).hex(),
                       refundKey=sha256(self.devices[self.buyer][1].pub).hex(),
                       refundAccount=describe(self.market.wallets[self.buyer].account),
                       sellerAccount=describe(self.market.wallets[self.seller].account),
                       amount=1_000_000, fee=50_000, secretHash=sha256(self.secret).hex(), wait=6, margin=36)
        self.assertEqual(funding['lockPlan'], dict(orderId=self.oid,buyer=self.buyer,seller=self.seller,
                                                   termsHash=terms,payment=payment))
        self.assertEqual(lock['params']['payment'], dict(payment,block=self.chain.height+1))


class TeamBalanceTradeTests(PluginTradeTests):
    """Same two devices and sales on the team path, without allocations.json."""
    origin = TEAM

    def submit_lock_receipt(self, fields, receipt):
        data = dict(action='lock', tradeId=self.oid, actor=self.buyer, **fields)
        args = dict(op='transfer', data=data, walletOrderFunding=True)
        with self.market.wallets[self.buyer].signer.operation(self.buyer, args, receipt):
            return self.market.transfer(self.buyer, data)

    def test_funding_rejects_injected_or_changed_plan_and_consumes_stale_approval(self):
        self.protocol = False
        fields = self.prepare_order()
        with self.assertRaises(Approval) as raised:
            self.transfer(self.buyer, 'lock', **fields)
        prompt = raised.exception.prompt
        receipt = self.approve(self.buyer, prompt, 'fundOrder')
        sent = self.node.sent
        plan = prompt['lockPlan']
        plan['payment']['amount'] += 1
        with self.assertRaises(MarketError):
            self.submit_lock_receipt(fields, dict(receipt,lockPlan=plan))
        # 即使其余备款参数不变，服务端重算的目标也必须与签名前保存的快照严格相同。
        with patch('plugin.payment_details', return_value=plan['payment']), self.assertRaisesRegex(MarketError, '交易条件'):
            self.submit_lock_receipt(fields, receipt)
        with self.assertRaisesRegex(MarketError, '已使用'):
            self.submit_lock_receipt(fields, receipt)
        self.assertEqual(self.node.sent, sent)
        self.assertFalse(self.chain.db.execute('SELECT 1 FROM order_funding').fetchone())

    def test_same_height_branch_change_rejects_old_lock_even_with_identical_params(self):
        self.protocol = False
        fields, funding = self.fund_pending_order()
        sent = self.node.sent
        self.node.mine()
        with self.assertRaises(Approval) as raised:
            self.transfer(self.buyer, 'lock', **fields)
        prompt = raised.exception.prompt
        receipt = self.approve(self.buyer, prompt, 'signLock')
        old_tip, txs = self.node.blocks.popitem()
        self.node.blocks[sha256(b'other branch').hex()] = txs
        with self.assertRaisesRegex(MarketError, '链尖已改变'):
            self.submit_lock_receipt(fields, receipt)
        self.assertNotEqual(old_tip, self.chain.tip)
        self.assertEqual(self.node.sent, sent)
        with self.assertRaises(Approval) as renewed:
            self.transfer(self.buyer, 'lock', **fields)
        fresh = renewed.exception.prompt
        self.assertNotEqual(fresh['id'], prompt['id'])
        self.assertEqual(fresh['params'], prompt['params'])
        lock = self.submit_lock_receipt(fields, self.approve(self.buyer, fresh, 'signLock'))
        self.assertEqual(lock['status'], 'pending')
        self.assertEqual(self.node.sent, sent + 1)
        self.assertEqual(self.chain.funding(self.oid).txid, funding['txId'])

    def test_funding_height_follows_active_chain_and_fee_is_rechecked(self):
        self.protocol = False
        fields, funding = self.fund_pending_order()
        sent = self.node.sent

        def check_height(expected):
            trade = self.portal.snapshot(self.buyer)['trades'][0]
            self.assertTrue(trade['fundingPending'])
            self.assertEqual(trade['termsTxId'], funding['txId'])
            self.assertEqual(trade['fundingHeight'], expected)

        check_height(0)
        self.assertEqual(self.transfer(self.buyer, 'lock', **fields), funding)
        self.node.mine()
        height = self.node.rules()['next_height'] - 1
        check_height(height)
        _, txs = self.node.blocks.popitem()
        check_height(0)
        with self.assertRaisesRegex(MarketError, '撤块'):
            self.transfer(self.buyer, 'lock', **fields)
        self.node.mine()
        self.node.pool.update(txs)
        self.node.mine()
        check_height(height + 1)
        self.node.fee_rate = 0.001
        with self.assertRaisesRegex(MarketError, '手续费'):
            self.transfer(self.buyer, 'lock', **fields)
        self.assertEqual(self.node.sent, sent)

    def test_two_stale_lock_approvals_reuse_same_funding(self):
        self.protocol = False
        fields, funding = self.fund_pending_order()
        sent = self.node.sent
        self.node.mine()
        approve = self.approve

        def approve_before_new_block(did, prompt, expected):
            params = prompt['params']
            self.assertEqual(params['payment']['block'], self.node.rules()['next_height'])
            tx = Transaction.parse(bytes.fromhex(params['raw']))
            self.assertEqual(tx.inputs[0].txid, funding['txId'])
            receipt = approve(did, prompt, expected)
            self.node.mine()
            return receipt

        with patch.object(self, 'approve', side_effect=approve_before_new_block):
            for _ in range(2):
                with self.assertRaisesRegex(MarketError, '链尖已改变'):
                    self.transfer(self.buyer, 'lock', 'signLock', **fields)
                self.assertEqual(self.node.sent, sent)
                self.assertFalse(self.node.pool)
        with patch.object(self.node, 'call', wraps=self.node.call) as calls:
            lock = self.transfer(self.buyer, 'lock', 'signLock', **fields)
            # 申请签名与回执各按真实输入报价一次，无需再次为虚拟输入报价。
            self.assertEqual(sum(c.args[0]=='getnetworkinfo' for c in calls.call_args_list), 2)
        self.assertEqual(lock['status'], 'pending')
        self.assertEqual(self.node.sent, sent + 1)
        self.assertEqual(list(self.node.pool), [lock['txId']])
        self.assertEqual(self.chain.funding(self.oid).txid, funding['txId'])
        trade = self.portal.snapshot(self.buyer)['trades'][0]
        self.assertNotIn('fundingHeight', trade)
        self.assertNotIn('fundingPending', trade)


if __name__ == '__main__':
    unittest.main()
