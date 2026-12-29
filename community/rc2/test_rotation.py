"""原 DID 在合成链完成 rotate / finish 后重新签名登录。"""
import unittest
from unittest.mock import patch

from xchain import p2pqh, script_address
from xchain.protocol import Account, Coin
from market import Market
from wallet_fixture import Portal, describe
from terms import MarketError
import test_plugin_trade as trading


class Rotation(unittest.TestCase):
    def setUp(self):
        self.keys = {}
        m = self.m = trading.TeamBalanceTradeTests()
        self.addCleanup(m.doCleanups)
        with patch.object(trading,'account',self.account):
            m.setUp()
        m.protocol = True

    def account(self,key):
        devices = key, trading.Device(), trading.Device()
        self.keys[key.pub] = devices
        return Account.public(*(device.pub for device in devices), delay=720)

    def prompt(self,did,a,key,refund):
        m = self.m
        info = dict(network='xctest2', walletFunding=True, status='active', did=did,
                    account=describe(a), publicKey=key.pub.hex(), refundPublicKey=refund.pub.hex(),
                    address=script_address(a.redeem), height=m.chain.height, tip=m.chain.tip)
        return m.portal.connect(info)['prompt']

    def authenticate(self,did,a,key,refund):
        m = self.m
        prompt = self.prompt(did,a,key,refund)
        self.assertEqual(m.portal.authorize(key.reply(prompt,m.origin)), {'did':did})
        m.devices[did]=key,refund

    def rotate(self,did,*,recovery=False):
        m = self.m
        wallet = m.market.wallets[did]
        phone,pc,card = self.keys[wallet.signer.pubkey]
        old = wallet.account
        new, refund = trading.Device(), trading.Device()
        dest = self.account(new)
        m.chain.register_descriptors(accounts=(dest,))
        balance = m.node.credit(200000,old.lock)
        fee = m.node.credit(50000,p2pqh(phone.pub))
        start = len(m.node.blocks)
        credential = m.chain.index.identities[did].credential
        tx = old.transition(did,dest,credential,balance,fee,phone,50000,
                            phase='start' if recovery else 'rotate',
                            signers=(pc,card) if recovery else (phone,pc),start=start if recovery else None)
        m.node.broadcast(tx)
        m.node.mine()
        m.chain.sync()
        self.assertTrue(m.portal.snapshot(did)['sessionRevoked'])
        if recovery:
            for a,k,r in [(old,phone,m.devices[did][1]),(dest,new,refund)]:
                with self.assertRaises(MarketError):
                    self.authenticate(did,a,k,r)
            fee = m.node.credit(50000,p2pqh(new.pub))
            m.node.mine(old.delay-2)
            final = old.transition(did,dest,Coin.at(tx),Coin.at(tx,1),fee,new,50000,
                                   phase='finish',start=start)
            m.node.broadcast(final)
            m.node.mine()
            m.chain.sync()
        with self.assertRaises(MarketError):
            self.authenticate(m.seller if did==m.buyer else m.buyer,dest,new,refund)
        with self.assertRaises(MarketError):
            m.portal.remember(did,dest,new.pub,refund.pub)
        challenge = self.prompt(did,dest,new,refund)
        with self.assertRaises(MarketError):
            m.portal.authorize(phone.reply(challenge,m.origin))
        self.assertEqual(m.market.wallets[did].account,old)
        self.authenticate(did,dest,new,refund)
        with self.assertRaises(MarketError):
            self.authenticate(did,dest,new,trading.Device())
        with self.assertRaises(MarketError):
            self.authenticate(did,old,phone,refund)
        self.assertEqual(m.market.wallets[did].account,dest)
        return dest

    def test_signed_history_restart_rewind(self):
        m = self.m
        m.lock_order()
        m.node.mine(6)
        m.worker.tick()
        m.node.mine()
        m.transfer(m.buyer,'accept',digest=m.digest)
        review = dict(type='review',author=m.buyer,tradeId=m.oid,score=5,text='原签收')
        saved = m.execute(m.buyer,review,'review')
        m.execute(m.seller,dict(type='review',author=m.seller,tradeId=m.oid,score=4,text='原互评'),'review')
        m.execute(m.seller,dict(type='reply',author=m.seller,reviewId=saved['recordId'],text='原回复'),'reply')
        prior = m.market.snapshot(m.seller)['reviews']
        old = m.market.wallets[m.buyer].account
        key,refund = m.devices[m.buyer]
        m.chain.sync()
        stale = self.prompt(m.buyer,old,key,refund)
        new = self.rotate(m.buyer)
        with self.assertRaises(MarketError):
            m.portal.authorize(key.reply(stale,m.origin))
        self.assertEqual(m.transfer(m.buyer,'open')['secret'],m.secret.hex())
        self.assertEqual(m.market.snapshot(m.buyer)['reviews'],prior)
        with self.assertRaises(MarketError):
            m.execute(m.buyer,dict(review,text='重评'))
        guests = {did:m.market.wallets[did] for did in m.portal.hidden}
        m.market = Market(m.chain,guests,m.worker.signer.pubkey,m.worker.hold)
        m.portal = Portal(m.market,None,m.origin,team_home=m.portal.team_home)
        self.assertEqual(m.market.wallets[m.buyer].account,new)
        self.assertEqual(m.market.snapshot(m.buyer)['reviews'],prior)
        m.node.blocks.popitem()
        m.chain.sync()
        with self.assertRaises(MarketError):
            m.transfer(m.buyer,'open')
        with self.assertRaises(MarketError):
            self.authenticate(m.buyer,old,key,trading.Device())
        self.authenticate(m.buyer,old,key,refund)
        self.assertEqual(m.market.snapshot(m.buyer)['reviews'],prior)

    def test_recovery_finish_no_inheritance_of_refund(self):
        m = self.m
        m.lock_order()
        m.node.mine()
        prior = m.market.snapshot(m.buyer)['trades'][0]
        self.rotate(m.buyer,recovery=True)
        t = m.market.snapshot(m.buyer)['trades'][0]
        self.assertEqual(t['lockTxId'],prior['lockTxId'])
        self.assertEqual(t['status'],'refundable')
        self.assertIn('原签退', t['refundNotice'])
        self.assertEqual(m.transfer(m.buyer,'refundTicket')['lockTxId'],t['lockTxId'])
        with self.assertRaisesRegex(MarketError,'原签退'):
            m.transfer(m.buyer,'refund')

    def test_seller_renewal_keeps_original_destination(self):
        m = self.m
        m.lock_order()
        m.node.mine(37)
        self.rotate(m.seller)
        self.assertFalse(m.market.snapshot(m.buyer)['listings'][0]['active'])
        m.transfer(m.buyer,'refund','signRefund')
        m.node.mine()
        self.assertEqual(m.market.snapshot(m.buyer)['trades'][0]['status'],'refunded')
