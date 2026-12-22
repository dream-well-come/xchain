"""合成区块 + RC2 真签名，不访问外部节点或用户钱包。"""
import json
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch
from xchain import Key, Transaction, TxInput, TxOutput, p2pqh, sha256
from xchain.protocol import Account, Coin
from xchain.crypto import SigningCancelled
from custody import seal
from chain import Chain
from claimant import Operator
from market import Market, Wallet, register
from terms import Policy, canonical
from test_chain import Replay


class Node(Replay):
    fee_rate=0.00001

    def call(self, method, *args):
        if method=='getnetworkinfo':
            return dict(relayfee=0.00001000)
        if method=='getmempoolinfo':
            return dict(mempoolminfee=self.fee_rate)
        return super().call(method,*args)


class MarketTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        path=Path(temp.name)
        self.node=Node()
        def wallet():
            keys=[Key.generate() for _ in range(3)]
            account=Account.public(*(k.pubkey for k in keys))
            def fund(n,kind):
                script=p2pqh(keys[0].pubkey) if kind=='registration' else account.lock
                src=Transaction([TxInput('01'*32,len(self.node.blocks))],[TxOutput(n,script)])
                self.node.broadcast(src)
                self.node.mine()
                return Coin.at(src)
            return Wallet('test',account,keys[0],fund)
        wallets=[wallet(),wallet()]
        self.c=Chain(self.node,path/'index',[w.account for w in wallets])
        self.addCleanup(self.c.close)
        users={}
        for w in wallets:
            users[register(self.c,w,50000)]=w
            self.node.mine()
        self.s,self.b=users
        self.worker=Operator(self.c,Key.generate(),path/'private')
        self.addCleanup(self.worker.vault.close)
        self.market=Market(self.c,users,self.worker.signer.pubkey,self.worker.hold)
        sale=dict(seller=self.s,fingerprint='stream-v1:'+'02'*32,mode='bundle',delivery='key',license='use')
        self.sample=dict(rate=10,unit='条',count=1,total=10,hash='11'*32)
        listing=self.market.submit(self.s,dict(sale,type='list',price='1000000'),dict(sample=self.sample))
        self.node.mine()
        self.buy=dict(sale,type='buy',listingId=listing['txId'],buyer=self.b,amount='1000000')
        self.id=self.market.submit(self.b,self.buy,dict(demandId='offchain'))['orderId']
        self.secret=bytes(range(32))
        self.fields=dict(digest='03'*32,secretHash=sha256(self.secret).hex(),factorHash='04'*32,packageHash='05'*32)

    def send(self,actor,action,**fields):
        return self.market.transfer(actor,dict(actor=actor,action=action,tradeId=self.id,**fields))

    def state(self):
        return self.market.snapshot(self.b)['trades'][0]

    def prepare(self):
        key=self.send(self.s,'custodyKey')['custodyKey']
        self.send(self.s,'seal',envelope=seal(key,self.id,self.fields,self.secret),**self.fields)
        self.send(self.b,'verify',**self.fields)

    def test_custody_and_signature(self):
        with self.assertRaises(ValueError):
            self.send(self.b,'lock',**self.fields)
        with self.assertRaises(ValueError):
            self.send(self.s,'seal',secret='ab'*32,**self.fields)
        self.prepare()
        with self.assertRaises(ValueError):
            self.send(self.b,'lock',**dict(self.fields,digest='09'*32))
        with self.assertRaises(ValueError):
            self.send(self.s,'lock',**self.fields)
        with self.c.db:
            self.c.db.execute("UPDATE orders SET proof='00'")
        with self.assertRaises(ValueError):
            self.send(self.b,'lock',**self.fields)
        self.assertIsNone(self.c.status(self.id))

    def test_receive_and_rollback(self):
        self.prepare()
        self.send(self.b,'lock',**self.fields)
        with self.assertRaises(ValueError):
            self.send(self.b,'lock',**self.fields)
        self.node.mine(6)
        self.assertEqual(self.state()['status'],'locked')
        self.worker.tick()
        self.assertEqual(self.state()['status'],'claimPending')
        with self.assertRaises(ValueError):
            self.send(self.b,'open')
        self.node.mine()
        self.assertEqual(self.state()['settlement'],'claimed')
        for who in [self.b,self.s]:
            with self.assertRaisesRegex(ValueError,'签收'):
                self.market.submit(who,dict(type='review',author=who,tradeId=self.id,score=5,text='未签收'),{})
        self.assertEqual(self.send(self.b,'open')['secret'],self.secret.hex())
        self.send(self.b,'accept',digest=self.fields['digest'])
        review=dict(type='review',author=self.b,tradeId=self.id,score=5,text='完整')
        self.market.submit(self.b,review,{})
        self.node.mine()
        self.assertEqual(len(self.market.snapshot(self.b)['reviews']),1)
        with self.c.db:
            self.c.db.execute('UPDATE orders SET opened=0')
        self.assertFalse(self.market.snapshot(self.s)['reviews'])
        self.send(self.b,'accept',digest=self.fields['digest'])
        # 评价前钱包还会准备一笔手续费输入。按领取的实际高度撤回。
        claim_height=self.state()['height']
        while self.node.rules()['next_height']-1 >= claim_height:
            self.node.blocks.popitem()
        self.assertEqual(self.state()['status'],'detached')
        self.assertTrue(self.state()['delivered'])
        self.assertFalse(self.market.snapshot(self.b)['reviews'])

    def test_issue_and_disclosure_do_not_authorize_resale(self):
        sale=dict(type='list',seller=self.b,license='use',fingerprint=self.buy['fingerprint'],
                  mode='bundle',delivery='key',price='1000000')
        with self.assertRaises(ValueError):
            self.send(self.b,'reportIssue')
        self.prepare()
        self.send(self.b,'lock',**self.fields)
        self.node.mine(6)
        self.worker.tick()
        with self.assertRaisesRegex(ValueError,'转售许可'):
            self.market.submit(self.b,sale,{})
        self.node.mine()
        with self.assertRaises(ValueError):
            self.send(self.s,'reportIssue')
        self.assertTrue(self.send(self.b,'reportIssue')['issueReported'])
        t=self.market.snapshot(self.s)['trades'][0]
        self.assertTrue(t['issueReported'] and t['secretExposed'])
        self.assertFalse(t['delivered'])
        with self.assertRaisesRegex(ValueError,'签收'):
            self.market.submit(self.b,dict(type='review',tradeId=self.id,author=self.b),{})
        self.send(self.b,'accept',digest=self.fields['digest'])
        with self.assertRaises(ValueError):
            self.send(self.b,'reportIssue')
        self.node.blocks.popitem()
        self.node.mine(31)
        self.assertEqual(self.state()['status'],'refundable')
        self.send(self.b,'refund')
        self.node.mine()
        restored=self.state()
        self.assertEqual(restored['status'],'refunded')
        self.assertEqual(restored['claimHistory'][0]['txId'],t['txId'])
        with self.assertRaisesRegex(ValueError,'转售许可'):
            self.market.submit(self.b,sale,{})

    def test_budget_and_route_checked_before_funding(self):
        self.send(self.b,'cancel')
        wallet=self.market.wallets[self.b]
        before=self.node.sent
        for fee in (None,-1,True,50000):
            wallet.funding_fee=fee
            with self.assertRaises(ValueError):
                self.market.submit(self.b,self.buy,dict(maxTotal='1100000'))
        self.id=self.market.submit(self.b,self.buy,dict(maxTotal='1150000'))['orderId']
        self.prepare()
        wallet.funding_fee=50001
        with self.assertRaisesRegex(ValueError,'含费'):
            self.send(self.b,'lock',**self.fields)
        wallet.funding_fee=50000
        wallet.refund_key=sha256(Key.generate().pubkey)
        with self.assertRaisesRegex(ValueError,'权限'):
            self.send(self.b,'lock',**self.fields)
        self.assertEqual(self.node.sent,before)

    def test_buyer_retries_after_signing_cancel_seller_device_offline(self):
        self.prepare()
        self.market.wallets[self.s].signer=None
        b=self.market.wallets[self.b]
        with patch.object(b,'fund',wraps=b.fund) as fund:
            with patch.object(b.signer,'sign',side_effect=SigningCancelled('test')):
                with self.assertRaises(SigningCancelled):
                    self.send(self.b,'lock',**self.fields)
            self.assertFalse(self.c.status(self.id))
            self.assertFalse(self.node.pool)
            self.assertEqual(self.send(self.b,'lock',**self.fields)['status'],'pending')
            self.assertEqual(fund.call_count,1)
        self.node.mine(6)
        self.worker.tick()
        self.node.mine()
        self.assertEqual(self.state()['status'],'confirmed')

    def test_invalid_refund_configuration_precedes_funding(self):
        self.send(self.b,'cancel')
        b=self.market.wallets[self.b]
        with patch.object(b,'fund') as fund:
            b.refund_account=self.market.wallets[self.s].account
            with self.assertRaisesRegex(ValueError,'配置冲突'):
                self.market.submit(self.b,self.buy,{})
            b.refund_account=None
            b.refund_key=sha256(self.market.operator)
            with self.assertRaisesRegex(ValueError,'配置冲突'):
                self.market.submit(self.b,self.buy,{})
            fund.assert_not_called()

    def test_change_of_branch_after_order_check_prevents_signature(self):
        self.prepare()
        buyer=self.market.wallets[self.b]
        lock=self.c.lock
        def change_branch(*args,**kwargs):
            _, txs=self.node.blocks.popitem()
            self.node.blocks['ac'*32]=txs
            return lock(*args,**kwargs)
        with patch.object(self.c,'lock',side_effect=change_branch),patch.object(buyer.signer,'sign') as sign:
            with self.assertRaisesRegex(ValueError,'链尖'):
                self.send(self.b,'lock',**self.fields)
            sign.assert_not_called()
        self.assertFalse(self.c.status(self.id))

    def test_old_signed_order_uses_original_terms(self):
        # 模拟旧数据库，旧签名不包含另列的付款人、权限和凭证号。
        db=self.c.db
        body=json.loads(db.execute('SELECT body FROM orders').fetchone()[0])
        for k in ('buyerCredential','sellerCredential','payerLock','payerKey','refundController','fundingFee','maxTotal'):
            del body[k]
        with db:
            db.execute('UPDATE orders SET body=?',(canonical(body),))
        self.prepare()
        self.send(self.b,'lock',**self.fields)
        self.node.mine(6)
        self.worker.tick()
        self.node.mine()
        # 替换当前运营方后，原交易仍可核对。
        self.market.operator=Key.generate().pubkey
        self.assertEqual(self.state()['status'],'confirmed')
        self.assertEqual(self.send(self.b,'open')['secret'],self.secret.hex())

    def test_legacy_wallet_or_missing_signer_keeps_read_only_access(self):
        self.prepare()
        self.send(self.b,'lock',**self.fields)
        self.node.mine(37)
        wallet=self.market.wallets[self.b]
        original=wallet.signer
        wallet.signer=None
        self.assertEqual(self.market.snapshot(self.b)['chain']['identityStatus'],'pending')
        self.assertTrue(self.state()['refundNotice'])
        with self.assertRaisesRegex(ValueError,'原签退'):
            self.send(self.b,'refund')
        wallet.old_signers=(original,)
        self.assertEqual(self.send(self.b,'refund')['status'],'refundPending')
        self.node.mine()
        self.assertEqual(self.state()['status'],'refunded')

    def test_wrong_credential_blocks_claim_and_new_operator_cannot_take_over(self):
        from terms import check_terms, commitment
        self.prepare()
        self.send(self.b,'lock',**self.fields)
        self.node.mine()
        self.c.sync()
        body,sig=self.c.db.execute('SELECT body,signature FROM orders').fetchone()
        order=json.loads(body)
        with self.assertRaisesRegex(ValueError,'领款权限'):
            check_terms(self.c,order,sig,Key.generate().pubkey,historical=True)
        order['sellerCredential']=order['buyerCredential']
        forged=self.market.wallets[self.s].signer.sign(commitment('order',order),network='xctest2').hex()
        with self.assertRaisesRegex(ValueError,'身份授权'):
            check_terms(self.c,order,forged,self.worker.signer.pubkey,historical=True)

    def test_refund_and_privacy(self):
        self.prepare()
        self.send(self.b,'lock',**self.fields)
        self.node.mine(36)
        with self.assertRaises(ValueError):
            self.send(self.b,'refund')
        self.node.mine()
        self.assertEqual(self.state()['status'],'refundable')
        self.send(self.b,'refund')
        self.node.mine()
        self.assertEqual(self.state()['status'],'refunded')
        with self.assertRaises(ValueError):
            self.send(self.b,'open')
        self.assertNotIn(self.secret.hex(),json.dumps(self.state()))
        note=self.c.index.records[self.buy['listingId']][1]
        self.assertFalse(note.matches(b'https://example.com'))

    def test_minimum_and_commission(self):
        policy=Policy()
        self.assertEqual(policy.quote()['minimum'],'3827')
        for p in ['78','1240','3826','-1','0','1.2','1'*200]:
            with self.assertRaises(ValueError):
                policy.check(p)
        addr=p2pqh(Key.generate().pubkey)
        with self.assertRaises(ValueError):
            replace(policy,commission=3828,recipient=addr).quote()
        charged=replace(policy,commission=3829,recipient=addr)
        self.assertEqual(charged.quote()['minimum'],'7656')
        with self.assertRaises(ValueError):
            charged.check('7655')

    def test_agent_and_fee_block_before_funding(self):
        self.prepare()
        w=self.market.wallets[self.b]
        self.send(self.b,'cancel')
        w.owner_did='owner'
        with self.assertRaises(ValueError):
            self.market.submit(self.b,self.buy,{})
        w.owner_did=''
        self.node.fee_rate=0.001
        self.id=self.market.submit(self.b,self.buy,{})['orderId']
        self.secret=b's'*32
        self.fields['secretHash']=sha256(self.secret).hex()
        self.prepare()
        before=self.node.sent
        with self.assertRaises(ValueError):
            self.send(self.b,'lock',**self.fields)
        self.assertEqual(before,self.node.sent)

    def test_refund_retry_only_when_unspent(self):
        self.prepare()
        self.send(self.b,'lock',**self.fields)
        self.node.mine(37)
        self.node.timeout=True
        with self.assertRaises(TimeoutError):
            self.send(self.b,'refund')
        normal=self.node.get_output
        self.node.get_output=lambda *_:None
        self.assertEqual(self.state()['status'],'unknown')
        with self.assertRaises(ValueError):
            self.send(self.b,'refund')
        self.node.timeout=False
        self.node.get_output=normal
        self.assertEqual(self.state()['status'],'refundable')
        self.send(self.b,'refund')
        with self.assertRaises(ValueError):
            self.send(self.b,'refund')
        self.node.mine()
        self.assertEqual(self.state()['status'],'refunded')
        self.node.blocks.popitem()
        self.assertEqual(self.state()['status'],'refundable')
        self.send(self.b,'refund')
        self.node.mine()
        self.assertEqual(self.state()['status'],'refunded')

    def test_only_publish_current_sample(self):
        self.assertEqual(self.market.snapshot(self.b)['listings'][0]['sample'], self.sample)
        self.assertNotIn('sample', self.state()['listing']['record'])
        sale=dict(self.buy,type='list',price='1000001')
        self.node.allowed=False
        with self.assertRaises(ValueError):
            self.market.submit(self.s,sale,dict(sample=self.sample))
        self.node.allowed=True
        self.market.submit(self.s,sale,{})
        self.node.mine()
        self.assertIsNone(self.market.snapshot(self.s)['listings'][0]['sample'])

    def test_revision_freezes_earlier_versions_and_keeps_publication_time(self):
        original=dict(type='list',seller=self.s,mode='bundle',license='use',delivery='key',
                      fingerprint=self.buy['fingerprint'],price='1200000',summary='初版')
        submit=lambda record:self.market.submit(self.s,record,{})['txId']
        visible=lambda:{l['id']:l for l in self.market.snapshot(self.b)['listings'] if l['active']}
        first=submit(original)
        self.node.mine()
        published=visible()[first]['publishedAt']
        old_buy=dict(self.buy,listingId=first,amount=original['price'])
        edit=dict(original,replaces=first,summary='修订')
        with self.assertRaises(ValueError):
            self.market.submit(self.b,dict(edit,seller=self.b),{})
        with self.assertRaises(ValueError):
            submit(dict(edit,fingerprint='sha256:'+'12'*32))
        self.node.allowed=False
        with self.assertRaises(ValueError):
            submit(edit)
        self.node.allowed=True
        self.assertIn(first,visible())
        second=submit(edit)
        self.assertNotIn(first,visible())
        self.assertNotIn(second,visible())
        with self.assertRaises(ValueError):
            self.market.submit(self.b,old_buy,{})
        self.assertEqual(submit(edit),second)
        self.node.mine()
        self.assertEqual(visible()[second]['publishedAt'],published)
        for record in (original,dict(edit,price='1200001')):
            with self.assertRaises(ValueError):
                submit(record)
        # 允许改回最初的条款，但只能通过当前版本发起，旧交易号永远不能下单。
        third=submit(dict(original,replaces=second))
        self.node.mine()
        self.assertEqual(visible()[third]['publishedAt'],published)
        self.assertNotIn(second,visible())
        self.node.blocks.popitem()
        self.assertFalse(set(visible()) & {first,second,third})
        self.assertEqual(self.market.snapshot(self.s)['pendingRecords'],
                         [dict(type='list',txId=third,status='detached')])
        self.assertEqual(submit(dict(type='retryRecord',txId=third)),third)
        self.node.mine()
        other=submit(dict(original,summary='同资产独立挂单'))
        self.node.mine()
        self.assertEqual(set(visible()),{third,other,self.buy['listingId']})
        for stale in (first,second):
            with self.assertRaises(ValueError):
                self.market.submit(self.b,dict(old_buy,listingId=stale),{})
        self.id=self.market.submit(self.b,dict(old_buy,listingId=third),{})['orderId']
        self.assertEqual(self.state()['listing']['record']['replaces'],second)
        self.prepare()

    def test_revision_rejects_any_order_including_cancellation(self):
        edit=dict(type='list',seller=self.s,mode='bundle',license='use',delivery='key',price='1200000',
                  fingerprint=self.buy['fingerprint'],replaces=self.buy['listingId'])
        before=self.node.sent
        for cancelled in (False,True):
            if cancelled:
                self.send(self.b,'cancel')
            with self.assertRaisesRegex(ValueError,'已有交易'):
                self.market.submit(self.s,edit,{})
        self.assertEqual(self.node.sent,before)

    def test_unknown_revision_freezes_old_listing_until_exact_replay(self):
        sale=dict(type='list',seller=self.s,mode='bundle',license='use',delivery='key',price='1300000',
                  fingerprint=self.buy['fingerprint'])
        sample=dict(sample=self.sample)
        old=self.market.submit(self.s,sale,sample)['txId']
        self.node.mine()
        broadcast=self.node.broadcast
        def drop(tx):
            if len(tx.inputs)==2:
                raise TimeoutError
            return broadcast(tx)
        with patch.object(self.node,'broadcast',drop), self.assertRaises(TimeoutError):
            self.market.submit(self.s,dict(sale,replaces=old,price='1400000'),sample)
        pending,=self.market.snapshot(self.s)['pendingRecords']
        self.assertEqual(pending['status'],'unknown')
        self.assertNotIn(old,{l['id'] for l in self.market.snapshot(self.b)['listings']})
        self.market.submit(self.s,dict(type='retryRecord',txId=pending['txId']),{})
        self.node.mine()
        latest=self.market.snapshot(self.b)['listings'][0]
        self.assertEqual(latest['id'],pending['txId'])
        self.assertEqual(latest['sample'],self.sample)

    def test_publication_replay_is_exact_private_and_idempotent(self):
        sale=dict(self.buy,type='list',price='1200000')
        broadcast=self.node.broadcast
        lost=[]
        def drop_data(tx):
            if len(tx.inputs)==2:
                lost.append(tx)
                raise TimeoutError
            return broadcast(tx)
        with patch.object(self.node,'broadcast',drop_data), self.assertRaises(TimeoutError):
            self.market.submit(self.s,sale,dict(sample=self.sample))
        self.node.mine(40)
        tid=lost[0].txid
        pending=self.market.snapshot(self.s)['pendingRecords']
        self.assertEqual(pending,[dict(type='list',txId=tid,status='unknown')])
        self.assertEqual(self.market.snapshot(self.b)['pendingRecords'],[])
        retry=dict(type='retryRecord',txId=tid)
        with self.assertRaises(ValueError):
            self.market.submit(self.b,retry,{})
        with patch.object(self.node,'get_output',return_value=None), self.assertRaises(ValueError):
            self.market.submit(self.s,retry,{})
        with self.assertRaises(ValueError):
            self.market.submit(self.s,sale,{})
        with self.assertRaises(ValueError):
            self.market.submit(self.s,dict(sale,price='1300000'),{})
        sent=self.node.sent
        self.assertEqual(self.market.submit(self.s,retry,{}),dict(status='pending',txId=tid))
        self.assertEqual(self.node.pool[tid].serialize(),lost[0].serialize())
        self.assertEqual(self.market.submit(self.s,sale,dict(sample=self.sample))['txId'],tid)
        self.node.mine()
        self.assertEqual(self.market.submit(self.s,retry,{})['status'],'confirmed')
        self.assertEqual(self.market.snapshot(self.b)['listings'][0]['sample'],self.sample)
        self.assertFalse(self.market.snapshot(self.s)['pendingRecords'])
        self.assertEqual(self.node.sent,sent+1)

    def test_expired_relock_uses_original_coin_and_tracks_prior_branch(self):
        self.prepare()
        original=self.send(self.b,'lock',**self.fields)['txId']
        self.node.mine()
        self.assertEqual(self.state()['status'],'locked')
        old=self.node.blocks.popitem()
        self.node.pool=old[1]
        self.assertEqual(self.state()['status'],'pending')
        with self.assertRaises(ValueError):
            self.send(self.b,'cancel')
        self.node.pool={}
        self.node.mine(2)
        with patch.object(self.node,'get_output',return_value=None):
            self.assertEqual(self.state()['status'],'detached')
            with self.assertRaises(ValueError):
                self.send(self.b,'lock',**self.fields)
        self.assertEqual(self.state()['status'],'expired')
        with self.assertRaises(ValueError):
            self.send(self.s,'cancel')
        source=self.c.funding(self.id)
        second=self.send(self.b,'lock',**self.fields)['txId']
        self.assertNotEqual(original,second)
        self.assertEqual(self.c.funding(self.id),source)
        self.node.pool={}
        for _ in range(2):
            self.node.blocks.popitem()
        self.node.blocks[old[0]]=old[1]
        restored=self.state()
        self.assertEqual((restored['lockTxId'],restored['status']),(original,'locked'))
        self.node.mine(5)
        self.worker.tick()
        self.node.mine()
        self.assertEqual(self.state()['status'],'confirmed')
        for _ in range(7):
            self.node.blocks.popitem()
        self.node.mine(8)
        self.assertNotEqual(self.state()['status'],'expired')
        with self.assertRaises(ValueError):
            self.send(self.b,'cancel')

    def test_cancel_expired_and_seller_decline_before_lock(self):
        self.prepare()
        # 此处只模拟预检成功、锁款未发出，不打断正常备款。
        broadcast=self.node.broadcast
        def drop_lock(tx):
            if tx.expiry:
                raise TimeoutError
            return broadcast(tx)
        with patch.object(self.node,'broadcast',drop_lock), self.assertRaises(TimeoutError):
            self.send(self.b,'lock',**self.fields)
        self.assertEqual(self.state()['status'],'unknown')
        self.node.mine()
        self.assertEqual(self.send(self.b,'cancel')['status'],'failed')
        self.assertEqual(self.state()['status'],'failed')
        self.id=self.market.submit(self.b,self.buy,dict(demandId='offchain'))['orderId']
        self.assertEqual(self.send(self.s,'cancel')['status'],'failed')
        with self.assertRaises(ValueError):
            self.prepare()

    def test_link_and_result_terms(self):
        link=dict(self.buy,type='list',price=self.buy['amount'],delivery='link')
        with self.assertRaises(ValueError):
            self.market.submit(self.s,link,{})
        link['fingerprint']='link-v1:'+'12'*32
        with self.assertRaises(ValueError):
            self.market.submit(self.s,link,dict(sample=self.sample))
        self.market.submit(self.s,link,{})
        self.node.mine()
        with self.assertRaises(ValueError):
            self.send(self.s,'prepareResult',resultFingerprint='sha256:'+'01'*32)
        buy=dict(self.buy,delivery='result',fingerprint='sha256:'+'af'*32)
        buy['listingId']=self.market.submit(self.s,dict(buy,type='list',price=buy['amount']),{})['txId']
        self.node.mine()
        for args in [{},{'analysis':' '},{'analysis':'test','inputFingerprint':'bad'}]:
            with self.assertRaises(ValueError):
                self.market.submit(self.b,buy,args)
        inp,out='sha256:'+'12'*32,'sha256:'+'34'*32
        self.id=self.market.submit(self.b,buy,dict(analysis='私下分析',inputFingerprint=inp))['orderId']
        with self.assertRaises(ValueError):
            self.send(self.s,'prepareResult',resultFingerprint=out)
        with self.assertRaises(ValueError):
            self.send(self.b,'inputReceived',inputFingerprint=inp)
        with self.assertRaises(ValueError):
            self.send(self.s,'inputReceived',inputFingerprint=out)
        with self.assertRaises(ValueError):
            self.prepare()
        self.send(self.s,'inputReceived',inputFingerprint=inp)
        with self.assertRaisesRegex(ValueError,'挂单原件'):
            self.send(self.s,'prepareResult',resultFingerprint=buy['fingerprint'])
        for _ in range(2):
            self.assertTrue(self.send(self.s,'inputReceived',inputFingerprint=inp)['inputReceived'])
            self.assertEqual(self.send(self.s,'prepareResult',resultFingerprint=out)['resultFingerprint'],out)
        with self.assertRaises(ValueError):
            self.send(self.s,'prepareResult',resultFingerprint=inp)
        self.prepare()
        held=self.worker.vault.execute('SELECT body FROM custody').fetchone()[0].decode()
        for private in ('私下分析',inp,out):
            self.assertNotIn(private,held)
        original=self.c.db.execute('SELECT body FROM orders WHERE id=?',(self.id,)).fetchone()[0]
        with self.c.db:
            self.c.db.execute('UPDATE orders SET body=? WHERE id=?',(original.replace(out.encode(),inp.encode()),self.id))
        with self.assertRaises(ValueError):
            self.send(self.b,'lock',**self.fields)
        with self.c.db:
            self.c.db.execute('UPDATE orders SET body=? WHERE id=?',(original,self.id))
        self.send(self.b,'lock',**self.fields)
        self.node.mine(6)
        self.worker.tick()
        self.node.mine()
        self.assertEqual(self.state()['status'],'confirmed')
        self.assertEqual(self.state()['resultFingerprint'],out)
        with patch.dict(self.market.wallets,other=self.market.wallets[self.s]):
            public=self.market.snapshot('other')['trades'][0]
        for key in ('inputReceived','analysis','inputFingerprint','resultFingerprint'):
            self.assertNotIn(key,public)
