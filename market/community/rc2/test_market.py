"""合成区块 + RC2 真签名，不访问外部节点或用户钱包。"""
import json
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch
from xchain import Key, Transaction, TxInput, TxOutput, p2pqh, sha256
from xchain.protocol import Account, Coin, Record, Reference
from xchain.protocol.guard import IdentityClient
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
            def fund(n,kind,note=None):
                script=p2pqh(keys[0].pubkey) if kind=='registration' else account.lock
                outputs=[TxOutput(n,script)]
                if note:
                    outputs.append(TxOutput(0,note.script))
                src=Transaction([TxInput('01'*32,len(self.node.blocks))],outputs)
                self.node.broadcast(src)
                self.node.mine()
                return Coin.at(src)
            return Wallet('test',account,keys[0],fund,supports_data=True)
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
        listing=self.market.submit(self.s,self.listing(**sale,price='1000000'),dict(sample=self.sample))
        self.node.mine()
        self.buy=dict(sale,type='buy',listingId=listing['listingId'],buyer=self.b,amount='1000000')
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

    def listing(self,**fields):
        return dict(type='list',seller=self.s,mode='bundle',delivery='key',license='use',
                    price='2000000',title='经验包',level='processed',summary='脱敏摘录',
                    tags=['经验'],fingerprint='dataset-v1:'+'08'*32) | fields

    def external(self,record,*,author=None,note=None):
        did=author or record['seller']
        w=self.market.wallets[did]
        fee=self.market.policy.fee
        coin=w.fund(fee,'publish')
        self.c.sync()
        value=note or Record.data(canonical(dict(schema='community/1',record=record)))
        tx=IdentityClient(self.node,self.c.index).publish(
            did,self.c.index.identities[did].credential,coin,w.signer,value,fee)
        return self.node.broadcast(tx)

    def test_external_listing_recheck_and_detach(self):
        record=self.listing()
        txid=self.external(record)
        context=dict(sample=self.sample)
        def attach():
            return self.market.import_record(self.s,txid,record,context)
        before=self.node.sent
        with self.assertRaisesRegex(ValueError,'已确认'):
            attach()
        self.node.mine()
        with patch.object(self.market.wallets[self.s].signer,'sign',side_effect=AssertionError):
            receipt=attach()
            self.assertEqual(receipt,dict(status='confirmed',txId=txid))
            listing=self.market.snapshot(self.b)['listings'][0]
            self.assertEqual(listing['sample'],self.sample)
            self.assertEqual(receipt,attach())
            self.assertEqual(receipt,self.market.submit(self.s,record,context))
            self.assertEqual(self.market.snapshot(self.b)['listings'][0],listing)
        with self.assertRaisesRegex(ValueError,'不同内容'):
            self.market.import_record(self.s,txid,record,{})
        self.assertFalse(self.c.db.execute('SELECT id FROM rc_sent WHERE id=?',(txid,)).fetchone())
        block,txs=self.node.blocks.popitem()
        self.assertNotIn(txid,[v['id'] for v in self.market.snapshot(self.b)['listings']])
        self.assertFalse(self.market.snapshot(self.s)['pendingRecords'])
        with self.assertRaisesRegex(ValueError,'已确认'):
            attach()
        with self.assertRaisesRegex(ValueError,'撤块'):
            self.market.submit(self.s,record,context)
        with self.assertRaisesRegex(ValueError,'本人的发布记录'):
            self.market.submit(self.s,dict(type='retryRecord',txId=txid),{})
        self.node.blocks[block]=txs
        self.assertEqual(listing,self.market.snapshot(self.b)['listings'][0])
        self.assertEqual(before,self.node.sent)
        duplicate=self.external(record)
        self.node.mine()
        with self.assertRaisesRegex(ValueError,'其他交易'):
            self.market.import_record(self.s,duplicate,record,context)
        self.market.submit(self.s,dict(record,replaces=txid,title='已调整'),context)
        self.node.mine()
        with self.assertRaisesRegex(ValueError,'已被修改'):
            attach()

    def test_external_requires_same_author_unlinked_data_and_exact_terms(self):
        record=self.listing()
        body=canonical(dict(schema='community/1',record=record))
        for options in (dict(author=self.b),
                        dict(note=Record.data_hash(bytes.fromhex('08'*32))),
                        dict(note=Record.data(body,Reference(self.buy['listingId'],1)))):
            txid=self.external(record,**options)
            self.node.mine()
            self.c.sync()
            self.assertIsNotNone(self.c.accepted_record(txid))
            with self.assertRaisesRegex(ValueError,'DATA'):
                self.market.import_record(self.s,txid,record,{})
        txid=self.external(record)
        self.node.mine()
        before=self.node.sent
        for who,tid,change in [(self.b,txid,{}),(self.s,None,{}),(self.s,'00'*32,{}),
                               (self.s,txid,dict(title='伪造')),(self.s,txid,dict(price='1000000')),
                               (self.s,txid,dict(seller=self.b)),(self.s,txid,dict(type='retryRecord')),
                               (self.s,txid,dict(replaces=self.buy['listingId']))]:
            with self.assertRaises(ValueError):
                self.market.import_record(who,tid,dict(record,**change),{})
        for change in (dict(hash=''),dict(count=2),dict(rate=True),dict(text='不公开正文')):
            with self.assertRaisesRegex(ValueError,'样本'):
                self.market.import_record(self.s,txid,record,dict(sample=dict(self.sample,**change)))
        self.assertEqual(before,self.node.sent)
        self.assertEqual(len(self.market.snapshot(self.b)['listings']),1)

    def test_external_invalid_price_and_resale(self):
        low=self.listing(price='1')
        txid=self.external(low)
        self.node.mine()
        with self.assertRaisesRegex(ValueError,'金额'):
            self.market.import_record(self.s,txid,low,{})
        self.prepare()
        self.send(self.b,'lock',**self.fields)
        self.node.mine(6)
        self.worker.tick()
        self.node.mine()
        resale=self.listing(seller=self.b,fingerprint=self.buy['fingerprint'])
        txid=self.external(resale)
        self.node.mine()
        with self.assertRaisesRegex(ValueError,'转售许可'):
            self.market.import_record(self.b,txid,resale,{})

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

    def test_cloud_order_binding(self):
        from cryptography.hazmat.primitives.asymmetric import ec
        from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
        def key():
            return ec.generate_private_key(ec.SECP256R1()).public_key().public_bytes(
                Encoding.X962,PublicFormat.UncompressedPoint).hex()
        receiver=dict(receiver=key(),draw=123)
        with self.assertRaisesRegex(ValueError,'数据集'):
            self.send(self.b,'cloudRequest',**receiver)
        sale=self.listing()
        txid=self.market.submit(self.s,sale,{})['listingId']
        self.node.mine()
        order=dict(self.buy,listingId=txid,fingerprint=sale['fingerprint'],amount=sale['price'])
        self.id=self.market.submit(self.b,order,{})['orderId']
        self.assertIsNone(self.send(self.s,'cloudReceiver')['receiver'])
        for actor,action,fields in [(self.s,'cloudRequest',receiver),(self.b,'cloudReceiver',{}),
                                    (self.b,'cloudRequest',dict(receiver,draw=-1)),
                                    (self.b,'cloudRequest',dict(receiver,receiver='04'+'00'*64))]:
            with self.assertRaises(ValueError):
                self.send(actor,action,**fields)
        self.assertIsNone(self.send(self.b,'cloudRequest',**receiver)['cloud'])
        self.assertEqual(self.send(self.s,'cloudReceiver'),receiver)
        self.assertEqual(self.state()['cloudStatus'],'requested')
        self.assertNotIn('cloudRevision',self.state())
        with self.assertRaisesRegex(ValueError,'原接收设备'):
            self.send(self.b,'cloudRequest',receiver=key(),draw=123)
        package=dict(sender=key(),iv='11'*12,cipher='22'*56)
        envelope=seal(self.send(self.s,'custodyKey')['custodyKey'],self.id,self.fields,self.secret)
        def publish(cloud):
            self.send(self.s,'seal',**receiver,cloud=cloud,envelope=envelope,**self.fields)
        with self.assertRaisesRegex(ValueError,'密封包'):
            publish(dict(package,url='https://example.org'))
        publish(package)
        self.assertEqual(self.send(self.b,'cloudRequest',**receiver)['cloud'],package)
        self.assertEqual(self.state()['cloudStatus'],'sent')
        self.assertEqual(self.state()['cloudRevision'],0)
        self.assertNotIn(package['cipher'],json.dumps(self.state()))

        # 旧库已发送的包升级后仍可读取，原包重试不产生新提醒。
        self.c.db.executescript("""
            ALTER TABLE cloud_orders RENAME TO original_cloud_orders;
            CREATE TABLE cloud_orders(id TEXT PRIMARY KEY, receiver TEXT NOT NULL, draw INTEGER NOT NULL, package TEXT);
            INSERT INTO cloud_orders SELECT id, receiver, draw, package FROM original_cloud_orders;
        """)
        self.market=Market(self.c,self.market.wallets,self.worker.signer.pubkey,self.worker.hold)
        self.assertEqual(self.send(self.b,'cloudRequest',**receiver)['cloud'],package)
        publish(dict(reversed(list(package.items()))))
        self.assertEqual(self.state()['cloudRevision'],0)
        for revision in (1,2):
            replacement=dict(package,iv=f'{revision:024x}',cipher=f'{revision:02x}'*56)
            publish(replacement)
            publish(replacement)
            self.assertEqual(self.state()['cloudRevision'],revision)
            self.assertNotIn('cloudRevision',self.market.snapshot(self.s)['trades'][0])
            self.assertEqual(self.send(self.b,'cloudRequest',**receiver)['cloud'],replacement)
        self.send(self.b,'cancel')
        self.assertNotIn('cloudRevision',self.state())
        with self.assertRaisesRegex(ValueError,'当前订单'):
            self.send(self.b,'cloudRequest',**receiver)

    def test_unaccepted_chain_review_requires_claim_keeps_original_marker_and_reply(self):
        self.prepare()
        self.send(self.b,'lock',**self.fields)
        review=dict(type='review',author=self.b,tradeId=self.id,score=2,text='待核对',unaccepted=True)
        seller=dict(review,author=self.s)
        self.node.mine(6)
        self.worker.tick()
        with self.assertRaisesRegex(ValueError,'结清'):
            self.market.submit(self.b,review,{})
        self.node.mine()
        for invalid in (dict(unaccepted=False),dict(unaccepted=1),dict(productScore=2),dict(score=True)):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                self.market.submit(self.b,dict(review,**invalid),{})
        with self.assertRaisesRegex(ValueError,'买家先'):
            self.market.submit(self.s,seller,{})
        saved=self.market.submit(self.b,review,{})
        self.assertFalse(self.market.snapshot(self.s)['reviews'])
        self.node.mine()
        note=self.market.snapshot(self.s)['reviews'][0]
        self.assertEqual(note,dict(review,id=saved['txId']))
        self.assertNotIn('reviewUntil',self.state())
        with self.assertRaisesRegex(ValueError,'买家先'):
            self.market.submit(self.s,seller,{})
        reply=dict(type='reply',author=self.s,reviewId=note['id'],text='卖家答复')
        self.market.submit(self.s,reply,{})
        self.node.mine()
        visible=self.market.snapshot(self.b)
        self.assertFalse(visible['trades'][0]['delivered'])
        self.assertEqual(visible['reviews'],[dict(note,reply=reply['text'])])
        self.assertEqual(next(i for i in visible['identities'] if i['did']==self.s)['reputation']['counted'],1)
        with self.assertRaisesRegex(ValueError,'转售许可'):
            self.market.submit(self.b,self.listing(seller=self.b,fingerprint=self.buy['fingerprint']),{})
        self.send(self.b,'accept',digest=self.fields['digest'])
        self.assertEqual(self.market.snapshot(self.s)['reviews'],visible['reviews'])
        with self.assertRaisesRegex(ValueError,'签收'):
            self.market.submit(self.s,seller,{})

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
        record=self.listing(title='旧版链上挂单',price=body['amount'],fingerprint=body['fingerprint'])
        txid=self.external(record)
        self.node.mine()
        self.market.import_record(self.s,txid,record,{})
        body.update(listingId=txid,listing=dict(schema='community/1',record=record))
        for k in ('anchor','listingSignature','separateFunding','buyerCredential','sellerCredential','payerLock','payerKey','refundController','fundingFee','maxTotal'):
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
        self.assertNotIn('termsTxId',self.state())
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
        t=self.state()
        self.assertNotIn(t['listingId'],self.c.index.records)
        source,=self.c.tx(t['lockTxId']).inputs
        self.assertEqual(source.txid,t['termsTxId'])
        self.assertEqual(self.c.tx(source.txid).outputs[-1],TxOutput(0,Record.data_hash(bytes.fromhex(t['termsHash'])).script))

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

    def test_payment_fee_matches_sdk_template(self):
        self.prepare()
        # 9,500 聪/kB 对 RC2 单输入模板足够，固定按 6 kB 收费会误拒。
        self.node.fee_rate=0.000095
        self.assertEqual(self.send(self.b,'lock',**self.fields)['status'],'pending')
        self.node.mine()
        self.assertEqual(self.state()['status'],'locked')

    def test_mismatched_funding_never_signed_or_funded_twice(self):
        self.prepare()
        wallet=self.market.wallets[self.b]
        original=wallet.fund
        def other(amount,kind,note):
            return original(amount,kind,Record.data(b'other order'))
        with patch.object(wallet,'fund',side_effect=other) as fund, patch.object(wallet.signer,'sign') as sign:
            for _ in range(2):
                with self.assertRaisesRegex(ValueError,'成交条款摘要'):
                    self.send(self.b,'lock',**self.fields)
            self.assertEqual(fund.call_count,1)
            sign.assert_not_called()
        self.assertIsNone(self.c.status(self.id))

    def test_original_lock_evidence_overrides_changed_terms(self):
        from terms import check_terms, commitment
        self.prepare()
        self.send(self.b,'lock',**self.fields)
        self.node.mine()
        self.c.sync()
        order=json.loads(self.c.db.execute('SELECT body FROM orders').fetchone()[0])
        seller=self.market.wallets[self.s]
        for change,reason in ((dict(packageHash='33'*32),'成交条款摘要'),(dict(listingSignature='00'),'卖家签名'),
                              (dict(anchor=None),'存证约定')):
            altered=dict(order,**change)
            sig=seller.signer.sign(commitment('order',altered),network='xctest2').hex()
            with self.assertRaisesRegex(ValueError,reason):
                check_terms(self.c,altered,sig,self.worker.signer.pubkey,historical=True)

    def test_wait_for_wallet_then_anchor_and_lock_once(self):
        self.send(self.b,'cancel')
        wallet=self.market.wallets[self.b]
        wallet.supports_data=False
        wallet.funding_fee=100
        with self.assertRaisesRegex(ValueError,'含费'):
            self.market.submit(self.b,self.buy,dict(maxTotal='1150099'))
        self.id=self.market.submit(self.b,self.buy,dict(maxTotal='1150100'))['orderId']
        self.prepare()
        with patch.object(wallet,'fund',wraps=wallet.fund) as fund:
            with patch.object(self.node,'mine'):
                first=self.send(self.b,'lock',**self.fields)
            self.assertEqual(first['status'],'fundingPending')
            self.assertEqual(first,self.send(self.b,'lock',**self.fields))
            self.assertTrue(self.state()['fundingPending'])
            self.assertNotIn('termsTxId',self.state())
            self.node.mine()
            second=self.send(self.b,'lock',**self.fields)
            self.assertEqual(second,self.send(self.b,'lock',**self.fields))
            self.assertNotEqual(first['txId'],second['txId'])
            self.assertEqual(self.state()['termsTxId'],second['txId'])
            self.assertNotIn('lockTxId',self.state())
            self.node.mine()
            self.assertEqual(self.send(self.b,'lock',**self.fields)['status'],'pending')
            fund.assert_called_once_with(1150000,'lock')
        self.node.mine(6)
        self.worker.tick()
        self.node.mine()
        self.assertEqual(self.state()['status'],'confirmed')
        self.assertEqual(self.c.funding(self.id).txid,second['txId'])

    def test_anchor_timeout_leaves_order_unlocked_without_repeated_payment(self):
        self.send(self.b,'cancel')
        wallet=self.market.wallets[self.b]
        wallet.supports_data=False
        self.id=self.market.submit(self.b,self.buy,{})['orderId']
        self.prepare()
        broadcast=self.node.broadcast
        def drop(tx):
            if len(tx.outputs)>1:
                raise TimeoutError
            return broadcast(tx)
        with patch.object(self.node,'broadcast',side_effect=drop), self.assertRaises(TimeoutError):
            self.send(self.b,'lock',**self.fields)
        with patch.object(wallet,'fund',side_effect=AssertionError), self.assertRaisesRegex(ValueError,'存证待核实'):
            self.send(self.b,'lock',**self.fields)
        self.assertNotIn('lockTxId',self.state())
        self.assertEqual(self.send(self.b,'cancel')['status'],'failed')

    def test_fee_change_during_funding_rechecks_before_lock(self):
        self.prepare()
        wallet=self.market.wallets[self.b]
        fund=wallet.fund
        def prepare(amount,kind,note):
            coin=fund(amount,kind,note)
            self.node.fee_rate=0.001
            return coin
        with patch.object(wallet,'fund',side_effect=prepare) as calls:
            with self.assertRaisesRegex(ValueError,'手续费'):
                self.send(self.b,'lock',**self.fields)
            self.assertIsNone(self.c.status(self.id))
            self.node.fee_rate=0.00001
            self.assertEqual(self.send(self.b,'lock',**self.fields)['status'],'pending')
            self.assertEqual(calls.call_count,1)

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

    def test_offchain_sample_and_signed_revision(self):
        self.assertEqual(self.market.snapshot(self.b)['listings'][0]['sample'], self.sample)
        self.assertNotIn('sample', self.state()['listing']['record'])
        original=self.listing()
        submit=lambda record,**context:self.market.submit(self.s,record,context)['listingId']
        visible=lambda:{l['id']:l for l in self.market.snapshot(self.b)['listings'] if l['active']}
        before=self.node.sent
        first=submit(original,sample=self.sample)
        self.assertEqual(submit(original,sample=self.sample),first)
        with self.assertRaisesRegex(ValueError,'不同内容'):
            submit(original)
        with self.assertRaisesRegex(ValueError,'样本'):
            submit(self.listing(price='1200000'),sample=dict(self.sample,text='不可写入正文'))
        published=visible()[first]['publishedAt']
        old_buy=dict(self.buy,listingId=first,amount=original['price'],fingerprint=original['fingerprint'])
        edit=dict(original,replaces=first,summary='修订')
        with self.assertRaises(ValueError):
            self.market.submit(self.b,dict(edit,seller=self.b),{})
        with self.assertRaises(ValueError):
            submit(dict(edit,fingerprint='sha256:'+'12'*32))
        seller=self.market.wallets[self.s]
        with patch.object(seller.signer,'sign',side_effect=SigningCancelled('test')), self.assertRaises(SigningCancelled):
            submit(edit)
        self.assertIn(first,visible())
        second=submit(edit)
        self.assertNotIn(first,visible())
        self.assertIsNone(visible()[second]['sample'])
        self.assertEqual(submit(edit),second)
        self.assertEqual(visible()[second]['publishedAt'],published)
        for record in (original,dict(edit,price='1200001')):
            with self.assertRaises(ValueError):
                submit(record)
        third=submit(dict(original,replaces=second))
        self.assertEqual(visible()[third]['publishedAt'],published)
        other=submit(dict(original,summary='同资产独立挂单'))
        self.assertEqual(set(visible()),{third,other,self.buy['listingId']})
        for stale in (first,second):
            with self.assertRaises(ValueError):
                self.market.submit(self.b,dict(old_buy,listingId=stale),{})
        self.id=self.market.submit(self.b,dict(old_buy,listingId=third),{})['orderId']
        self.assertEqual(self.state()['listing']['record']['replaces'],second)
        self.prepare()
        self.assertEqual(self.node.sent,before)

    def test_withdrawal_is_signed_and_relisting_has_new_id(self):
        sale=self.listing()
        first=self.market.submit(self.s,sale,{})['listingId']
        record=dict(type='withdraw',seller=self.s,listingId=first)
        with self.assertRaises(ValueError):
            self.market.submit(self.b,dict(record,seller=self.b),{})
        seller=self.market.wallets[self.s]
        with patch.object(seller.signer,'sign',side_effect=SigningCancelled('test')), self.assertRaises(SigningCancelled):
            self.market.submit(self.s,record,{})
        self.assertIn(first,{l['id'] for l in self.market.snapshot(self.b)['listings']})
        for _ in range(2):
            self.assertEqual(self.market.submit(self.s,record,{}),dict(status='withdrawn',listingId=first))
        with self.assertRaises(ValueError):
            self.market.submit(self.s,dict(sale,replaces=first),{})
        second=self.market.submit(self.s,sale,{})['listingId']
        self.assertNotEqual(first,second)
        self.assertNotIn(first,{l['id'] for l in self.market.snapshot(self.b)['listings']})

    def test_invalid_signature_or_signed_sample_disables_listing(self):
        db=self.c.db
        tid=self.buy['listingId']
        self.prepare()
        row=db.execute('SELECT * FROM signed_listings WHERE id=?',(tid,)).fetchone()
        changed=json.loads(row['body'])
        changed['sample']['hash']='00'*32
        for content,sig in [(canonical(changed),row['signature']),(row['body'],b'bad')]:
            with db:
                db.execute('UPDATE signed_listings SET body=?,signature=? WHERE id=?',(content,sig,tid))
            self.assertNotIn(tid,{l['id'] for l in self.market.snapshot(self.b)['listings']})
            with self.assertRaises(ValueError):
                self.send(self.b,'lock',**self.fields)
        self.assertFalse(self.c.status(self.id))

    def test_revision_rejects_any_order_including_cancellation(self):
        edit=self.listing(price='1200000',fingerprint=self.buy['fingerprint'],replaces=self.buy['listingId'])
        withdraw=dict(type='withdraw',seller=self.s,listingId=self.buy['listingId'])
        before=self.node.sent
        for cancelled in (False,True):
            if cancelled:
                self.send(self.b,'cancel')
            for record in (edit,withdraw):
                with self.assertRaisesRegex(ValueError,'已有交易'):
                    self.market.submit(self.s,record,{})
        self.assertEqual(self.node.sent,before)

    def test_locked_listing_recovers_read_only_from_order_snapshot(self):
        self.prepare()
        self.send(self.b,'lock',**self.fields)
        self.node.mine(6)
        with self.c.db:
            self.c.db.execute("UPDATE signed_listings SET signature=x'00'")
        self.worker.tick()
        self.node.mine()
        self.assertEqual(self.state()['status'],'confirmed')
        old,=self.market.snapshot(self.b)['listings']
        self.assertEqual(old['id'],self.buy['listingId'])
        self.assertFalse(old['active'])
        self.assertIsNone(old['sample'])
        self.assertEqual(self.send(self.b,'open')['secret'],self.secret.hex())
        with self.assertRaisesRegex(ValueError,'不匹配'):
            self.market.submit(self.b,self.buy,{})

    def test_legacy_publication_replay_is_exact_private_and_idempotent(self):
        # 用旧版本同样的凭证和登记格式构造一笔已签、广播超时的 DATA。
        sale=self.listing()
        w=self.market.wallets[self.s]
        body=canonical(dict(schema='community/1',record=sale))
        ref='data/'+sha256(body).hex()
        coin=w.fund(50000,'publish')
        self.c.sync()
        tx=IdentityClient(self.node,self.c.index).publish(
            self.s,self.c.index.identities[self.s].credential,coin,w.signer,Record.data(body),50000)
        with self.c.db:
            self.c.db.execute('INSERT INTO records VALUES (?,?,?,?,?)',(ref,self.s,body,canonical(self.sample).decode(),1))
        with patch.object(self.node,'broadcast',side_effect=TimeoutError), self.assertRaises(TimeoutError):
            self.c.submit(ref,tx,publication=True)
        self.node.mine(40)
        tid=tx.txid
        self.assertEqual(self.market.snapshot(self.s)['pendingRecords'],[dict(type='list',txId=tid,status='unknown')])
        self.assertEqual(self.market.snapshot(self.b)['pendingRecords'],[])
        retry=dict(type='retryRecord',txId=tid)
        with self.assertRaises(ValueError):
            self.market.submit(self.b,retry,{})
        with patch.object(self.node,'get_output',return_value=None), self.assertRaises(ValueError):
            self.market.submit(self.s,retry,{})
        sent=self.node.sent
        with self.assertRaises(ValueError):
            self.market.submit(self.s,sale,dict(sample=self.sample))
        # 旧发布阻塞身份凭证时，其他普通挂单仍可签名发布。
        self.assertEqual(self.market.submit(self.s,dict(sale,price='1300000'),{})['status'],'saved')
        self.assertEqual(self.node.sent,sent)
        self.assertEqual(self.market.submit(self.s,retry,{}),dict(status='pending',txId=tid))
        self.assertEqual(self.node.pool[tid].serialize(),tx.serialize())
        self.node.mine()
        self.assertEqual(self.market.submit(self.s,retry,{})['status'],'confirmed')
        original=next(l for l in self.market.snapshot(self.b)['listings'] if l['id']==tid)
        self.assertEqual(original['sample'],self.sample)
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
        link=self.listing(price=self.buy['amount'],delivery='link')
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
        buy['listingId']=self.market.submit(self.s,self.listing(delivery='result',fingerprint=buy['fingerprint'],
                                                                   price=buy['amount']),{})['listingId']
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
