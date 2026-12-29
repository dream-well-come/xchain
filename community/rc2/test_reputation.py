"""R-08 信誉只读索引。纯函数边界 + 有签名的隔离交易重放。"""
from types import SimpleNamespace
from unittest import TestCase

from xchain import TxOutput, p2pqh
from xchain.protocol import Coin
import test_market as trading
from reputation import summaries


class Ratings(TestCase):
    def setUp(self):
        self.trades, self.reviews = [], []
        self.states = {x: ('active', '') for x in 'ABCDXYS'}
        self.owners = {}
        self.index = SimpleNamespace(identity_history={
            x: [dict(txid=x, height=1, accepted=True, phase='register')] for x in self.states},
            output_evidence=self.evidence)
        self.chain = SimpleNamespace(index=self.index, height=1000)

    def evidence(self, tx, n):
        self.assertEqual(n, 0)
        return dict(complete=True, missing=[], source_hash='block',
                    source_height=self.trades[int(tx[1:])]['height'], status='unspent')

    def receipt(self, buyer, seller, lock, score=None, *, feedback=None, product=None, **changes):
        i = len(self.trades)
        t = dict(id=str(i), buyer=buyer, seller=seller, amount='100000', delivered=True,
                 txId='t'+str(i), lockTxId='l'+str(i), lockHeight=lock, lockIndex=i+1,
                 height=lock+6, index=i+1, blockHash='block', status='confirmed', settlement='claimed')
        t.update(changes)
        self.trades.append(t)
        if score is not None:
            self.reviews.append(dict(tradeId=t['id'], author=buyer, score=score, text='评价'))
            if product is not None:
                self.reviews[-1]['productScore'] = product
        if feedback is not None:
            self.reviews.append(dict(tradeId=t['id'], author=seller, score=feedback, text='买家评价'))
        return t

    def build(self, products=None):
        return summaries(self.chain, self.states, self.trades, self.reviews,
                         lambda x: self.owners.get(x, x), products=products)

    def history(self, name, grade=5, when=150, role='buyer'):
        for did in 'XY':
            if role == 'buyer':
                self.receipt(name, did, when, feedback=grade)
            else:
                self.receipt(did, name, when, grade)

    def test_identity_requires_original_accepted_registration(self):
        events = self.index.identity_history['A']
        events.insert(0, dict(txid='A', height=2, accepted=True, phase='rotate'))
        self.assertEqual(self.build()['A']['firstHeight'], 1)
        for change in (dict(txid='B'), dict(accepted=False), dict(height=1001), dict(height=True), dict(height=0)):
            events[-1] = dict(dict(txid='A', height=1, accepted=True, phase='register'), **change)
            self.assertIsNone(self.build()['A']['firstHeight'])

    def test_merged_owner_no_self_trade_or_duplicate_ballots(self):
        self.owners['C'] = 'A'
        self.receipt('A','C',200,5)
        t = self.receipt('A','S',200,4)
        self.receipt('C','S',202,5)
        self.trades.extend([dict(t,id='copy'),dict(t,txId='new'),dict(t,id='dup',txId='new')])
        self.reviews.extend([self.reviews[-1],dict(tradeId=t['id'],author='B',score=1,text='无关')])
        self.assertEqual(self.build()['A']['trades'], 1)
        s = self.build()['S']
        self.assertEqual((s['trades'],s['peers'],s['reviewers'],s['reviews'],s['counted']), (2,1,1,2,1))
        self.assertEqual((s['matureCount'],s['weight100'],s['score100']), (0,20,333))
        self.assertTrue(s['provisional'])

    def test_rollback_unaccepted_refunded_pending_invalid(self):
        for status in ('refunded','ordered','unknown','detached','failed','locked'):
            self.receipt('A','S',200,5,status=status)
        self.receipt('A','S',200,5,settlement='refunded')
        self.receipt('A','S',200,5,height=237)
        self.receipt('A','S',200,5,height=205)
        self.receipt('A','S',996,5)
        self.receipt('A','S',200,5,delivered=False)
        for score in ('5',True,0,6,2.5):
            self.receipt('A','S',200,score)
        s = self.build()['S']
        self.assertEqual((s['reviews'],s['trades'],s['peers']), (0,6,1))
        self.assertIsNone(s['score100'])
        self.assertFalse(s['provisional'])

    def test_both_directions_36_inclusive_and_detach(self):
        self.receipt('A','S',200,5)
        self.receipt('A','S',201,5)
        last = self.receipt('S','A',236,5)
        self.receipt('A','S',273,5)
        self.assertEqual(self.build()['S']['reciprocal'], 3)
        self.assertEqual(self.build()['A']['reciprocal'], 3)
        last['status'] = 'detached'
        self.assertEqual(self.build()['A']['reciprocal'], 0)

    def test_history_is_prior_to_lock_not_future_or_subject(self):
        self.history('A',5,194)
        self.receipt('A','S',200,5)
        self.assertEqual(self.build()['S']['matureCount'], 0)
        self.receipt('A','S',201,5)
        self.assertEqual(self.build()['S']['matureCount'], 1)
        self.receipt('B','X',150,feedback=5)
        self.receipt('B','S',151,feedback=5)
        self.receipt('B','S',220,5)
        s = self.build()['S']
        self.assertEqual((s['counted'], s['matureCount'], s['weight100']), (2,1,120))
        self.assertTrue(s['provisional'])

    def test_age_at_lock_recovery_and_missing_evidence(self):
        self.history('A')
        self.receipt('A','S',200,5)
        self.index.identity_history['A'][0]['height'] = 57
        s = self.build()['S']
        self.assertEqual((s['matureCount'],s['weight100']), (0,20))
        self.index.identity_history['A'][0]['height'] = 56
        s = self.build()['S']
        self.assertEqual((s['matureCount'],s['weight100']), (1,100))
        self.states['A'] = ('recovering','')
        self.assertEqual(self.build()['S']['counted'], 0)
        self.states['A'] = ('active','')
        self.index.output_evidence = lambda *args: dict(complete=False)
        s = self.build()['S']
        self.assertEqual((s['counted'],s['unknown'],s['reviews']), (0,1,1))

    def test_independent_reputation_weight_without_amount_or_volume_inflation(self):
        self.history('A',5)
        self.history('B',1)
        for n in range(100):
            self.receipt('B','S',200+n,1,amount='2000000000000000')
        self.assertEqual(self.build()['S']['score100'], 267)
        self.receipt('A','S',200,5)
        s = self.build()['S']
        self.assertEqual((s['reviews'],s['counted'],s['weight100'],s['score100']), (101,2,120,433))
        self.assertFalse(s['provisional'])
        self.receipt('B','S',300,5)
        self.assertEqual(self.build()['S']['score100'], 500)
        self.states['S'] = ('pending','')
        self.assertIsNone(self.build()['S']['score100'])

    def test_weak_history_does_not_produce_false_five_stars(self):
        for p in 'AB':
            self.history(p,None)
            self.receipt(p,'S',200,5)
        s = self.build()['S']
        self.assertEqual((s['counted'],s['weight100'],s['score100']), (2,40,357))
        self.assertTrue(s['provisional'])

    def test_newcomers_cannot_trigger_formal_score(self):
        for person in 'ABCDX':
            self.receipt(person,'S',10,5,listingId='item',product=1)
        products = {}
        s = self.build(products)['S']['seller']
        self.assertEqual((s['counted'],s['weight100'],s['matureCount'],s['score100']), (5,100,0,400))
        self.assertEqual(products['item']['score100'], 200)
        self.assertTrue(s['provisional'] and products['item']['provisional'])

    def test_roles_separate_history_and_latest_vote(self):
        # A 做卖家时已有成熟历史，但这不能提高 A 做买家时的评价权重。
        self.history('A', role='seller')
        self.receipt('A','S',200,1,listingId='item',product=5)
        self.receipt('S','A',250,feedback=5)
        products = {}
        s = self.build(products)['S']
        self.assertEqual((s['seller']['weight100'],s['seller']['score100']), (20,267))
        self.assertEqual((s['buyer']['weight100'],s['buyer']['score100']), (100,400))
        self.assertEqual((s['counted'],s['weight100'],s['score100']), (1,100,400))
        self.assertEqual((products['item']['weight100'],products['item']['score100']), (20,333))

    def test_product_distinct_from_seller_and_exact_mature_threshold(self):
        self.history('A',3)
        self.history('B',2)
        self.receipt('A','S',200,5,listingId='first',product=1)
        self.receipt('B','S',210,5,listingId='first',product=2)
        self.receipt('B','S',220,5,listingId='second',product=4)
        self.receipt('A','S',230,5,listingId='first')  # 旧签名没有商品星级
        products = {}
        s = self.build(products)['S']['seller']
        item = products['first']
        self.assertEqual((s['reviews'],s['counted'],s['matureWeight100'],s['score100']), (4,2,100,500))
        self.assertEqual((item['trades'],item['reviews'],item['counted'],item['score100']), (3,2,2,140))
        self.assertFalse(s['provisional'] or item['provisional'])
        self.assertTrue(products['second']['provisional'])
        self.assertEqual(products['second']['score100'],329)
        self.assertNotIn('firstHeight', item)

    def test_latest_product_vote_per_owner_and_chain_rollback(self):
        self.owners['C'] = 'A'
        a = self.receipt('A','S',180,1,listingId='item',product=1)
        c = self.receipt('C','S',200,3,listingId='item',product=5)
        self.reviews.reverse()
        self.reviews.append(dict(self.reviews[0], productScore=2))
        products = {}
        self.build(products)
        item = products['item']
        self.assertEqual((item['counted'],item['peers'],item['reviews'],item['score100']), (1,1,2,333))
        c['status'] = 'detached'
        self.build(products)
        self.assertEqual(products['item']['score100'], 267)
        a['status'] = 'detached'
        self.build(products)
        self.assertEqual(products, {})

    def test_product_score_requires_valid_buyer_review(self):
        self.receipt('A','S',200,5,listingId='item')
        for invalid in [True,1.0,'5',0,6,None]:
            self.receipt('A','S',210,4,listingId='item')
            self.reviews[-1]['productScore'] = invalid
        self.receipt('A','S',220,feedback=3,listingId='item')
        self.reviews[-1]['productScore'] = 5
        self.receipt('A','S',230,5,listingId='item',product=4,delivered=False)
        self.receipt('A','S',240,5,listingId='item',product=3,status='refunded')
        products = {}
        s = self.build(products)['S']
        self.assertEqual((s['reviews'],s['score100']), (1,333))
        self.assertEqual(products['item']['reviews'], 0)
        self.assertIsNone(products['item']['score100'])

    def test_unaccepted_review_uses_prior_maturity_without_creating_it(self):
        for did in 'XY':
            self.receipt('A',did,150,5,feedback=5,delivered=False)
            for note in self.reviews[-2:]:
                note['unaccepted']=True
        self.receipt('A','S',220,1,listingId='item',product=2,delivered=False)
        self.reviews[-1]['unaccepted']=True
        products={}
        s=self.build(products)['S']['seller']
        self.assertEqual((s['counted'],s['weight100'],s['matureCount'],s['score100']),(1,20,0,267))
        self.assertEqual(products['item']['weight100'],20)
        for t in self.trades[:2]:
            t['delivered']=True
        s=self.build(products)['S']['seller']
        self.assertEqual((s['counted'],s['weight100'],s['matureCount'],s['score100']),(1,100,1,200))
        self.assertEqual(products['item']['weight100'],100)
        self.reviews[-1]['pendingUntil']=999
        self.assertIsNone(self.build(products)['S']['score100'])
        self.assertIsNone(products['item']['score100'])

    def test_unaccepted_marker_is_strict_and_does_not_bypass_reciprocal_or_branch_checks(self):
        trade=self.receipt('A','S',200,5,listingId='item',product=1,delivered=False)
        note=self.reviews[-1]
        products={}
        for value in (1,False,None,'true'):
            note['unaccepted']=value
            self.assertEqual(self.build(products)['S']['reviews'],0)
        note['unaccepted']=True
        self.assertEqual(self.build(products)['S']['counted'],1)
        reverse=self.receipt('S','A',236,5)
        self.assertEqual(self.build(products)['S']['counted'],0)
        self.assertEqual(products['item']['reciprocal'],1)
        reverse['status']='detached'
        self.index.output_evidence=lambda *args:dict(complete=False)
        self.assertEqual(self.build(products)['S']['counted'],0)
        self.assertEqual(products['item']['unknown'],1)
        trade['status']='refunded'
        self.assertEqual(self.build(products)['S']['reviews'],0)
        self.assertNotIn('item',products)

    def test_blind_review_does_not_change_any_rating_before_release(self):
        self.receipt('A','S',150,5,listingId='item',product=1)
        r = self.reviews.pop()
        products = {}
        baseline = self.build(products)
        item = products['item']
        self.reviews.append(dict(r, pendingUntil=1))
        self.assertEqual(self.build(products), baseline)
        self.assertEqual(products['item'], item)
        del self.reviews[-1]['pendingUntil']
        self.assertEqual(self.build(products)['S']['seller']['score100'], 333)
        self.assertEqual(products['item']['score100'], 267)

    def test_missing_identity_or_evidence_and_reciprocal_exclude_all_scopes(self):
        self.receipt('A','S',200,5,listingId='item',product=5)
        reverse = self.receipt('S','A',236,5)
        products = {}
        def excluded():
            s = self.build(products)['S']
            for scope in (s, s['seller'], products['item']):
                self.assertEqual(scope['counted'], 0)
                self.assertIsNone(scope['score100'])
        excluded()
        self.assertEqual(products['item']['reciprocal'], 1)
        reverse['status'] = 'detached'
        for did in ('A','S'):
            event = self.index.identity_history[did][0]
            for h in (None,201):
                event['height'] = h
                excluded()
            event['height'] = 1
        self.index.output_evidence = lambda *args: dict(complete=False)
        excluded()
        self.assertEqual(products['item']['unknown'], 1)

    def test_signed_payment_return_and_reorg(self):
        m = trading.MarketTests()
        self.addCleanup(m.doCleanups)
        m.setUp()
        m.prepare()
        m.send(m.b,'lock',**m.fields)
        m.node.mine(6)
        m.worker.tick()
        m.node.mine()
        m.send(m.b,'accept',digest=m.fields['digest'])
        m.market.submit(m.b,dict(type='review',author=m.b,tradeId=m.id,score=5,text='签收'),{})
        m.node.mine()

        def summary():
            snap = m.market.snapshot(m.b)
            return next(i['reputation'] for i in snap['identities'] if i['did']==m.s)

        s = summary()
        self.assertEqual(s['firstHeight'], m.c.index.identity_history[m.s][0]['height'])
        self.assertEqual((s['reviews'],s['peers'],s['returned']), (1,1,0))
        self.assertEqual((s['seller']['score100'],s['buyer']['score100']), (333,None))
        buyer, seller = m.market.wallets[m.b], m.market.wallets[m.s]
        t = m.state()
        income = Coin.at(m.c.tx(t['txId']),0)
        for dest in (buyer.account.lock,p2pqh(buyer.signer.pubkey),seller.account.lock):
            tx = seller.account.pay(income,seller.signer,(TxOutput(income.value-50000,dest),),50000)
            m.node.broadcast(tx)
            self.assertEqual(summary()['returned'], 0)
            m.node.mine()
            rating = summary()
            self.assertEqual(rating['returned'], int(dest != seller.account.lock))
            self.assertEqual(rating['seller']['score100'], None if dest != seller.account.lock else 333)
            m.node.blocks.popitem()
            self.assertEqual(summary()['returned'], 0)
        for delta in (36,37):
            m.node.mine(t['height']+delta-m.c.height-1)
            tx = seller.account.pay(income,seller.signer,(TxOutput(income.value-50000,buyer.account.lock),),50000)
            m.node.broadcast(tx)
            m.node.mine()
            self.assertEqual(summary()['returned'], int(delta==36))
            m.node.blocks.popitem()
            m.c.sync()
        while m.node.rules()['next_height']-1 >= t['height']:
            m.node.blocks.popitem()
        s = summary()
        self.assertEqual((s['reviews'],s['trades'],s['peers'],s['returned']), (0,0,0,0))
