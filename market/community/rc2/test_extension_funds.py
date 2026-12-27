"""模拟插件独立签名，不读取真实钱包。隔离节点实测使用临时签名器和新生成的测试币。"""
import os
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

from xchain import COIN, Key, TxInput, TxOutput, Transaction, address, p2pqh, sha256
from xchain.protocol import Record
from claimant import Operator
from custody import seal
from market import Market
from sandbox import Sandbox, node, temporary_root
from team_funds import Funds
import test_market
from test_team_funds import WalletNode


def signed(proposal, account, source, keys, *, sequence=0xffffffff, edit=None, **opts):
    inputs = tuple(TxInput(source.txid,i,sequence=sequence) for i in range(len(keys)))
    outputs = [TxOutput(int(proposal['price'])+100000,account.lock)]
    change = sum(o.amount for o in source.outputs[:len(keys)]) - outputs[0].amount - 50000
    if change:
        outputs.append(TxOutput(change, p2pqh(keys[0].pubkey)))
    note = Record.data_hash(bytes.fromhex(proposal['termsHash']))
    outputs.append(TxOutput(0,note.script))
    tx = Transaction(inputs, edit(*outputs) if edit else outputs, **opts)
    for i,key in enumerate(keys):
        tx = tx.sign(i,source.outputs[i],key)
    return tx


def params(tx):
    return dict(txId=tx.txid,raw=tx.serialize().hex())


class ExtensionTests(unittest.TestCase):
    def setUp(self):
        c = self.c = test_market.MarketTests()
        self.addCleanup(c.doCleanups)
        with patch.object(test_market,'Node',WalletNode):
            c.setUp()
        c.send(c.b,'cancel')
        c.market.team_funds = {d:Funds(c.c,w) for d,w in c.market.wallets.items()}
        self.f = c.market.team_funds[c.b]
        self.key = Key.generate()
        self.order()

    def order(self):
        c = self.c
        c.id = c.market.submit(c.b,c.buy,dict(maxTotal='1150000'))['orderId']
        c.prepare()
        self.proposal = self.act('extensionQuote')['proposal']

    def act(self, action, **data):
        return self.c.send(self.c.b,action,**(self.c.fields | data))

    def source(self, n=1, value=3000000, keys=None, reward=False, blocks=1):
        client = self.c.node
        points = TxInput('00'*32,0xffffffff) if reward else TxInput('32'*32,client.sent)
        tx = Transaction([points], [TxOutput(value,p2pqh(k.pubkey)) for k in keys or [self.key]*n])
        client.broadcast(tx)
        client.mine(blocks)
        return tx

    def sign(self, source, keys=None, **opts):
        return signed(self.proposal,self.f.account,source,keys or [self.key]*len(source.outputs),**opts)

    def submit(self, tx, **data):
        return self.act('extensionFund',**(params(tx) | data))

    def test_strict_quote_and_order_permission(self):
        c = self.c
        self.assertEqual(self.proposal,dict(
            version=1, network='xctest2', orderId=c.id, buyer=c.b, marketAddress=self.f.market_address,
            termsHash=c.state()['termsHash'],price='1000000',fundingFee='50000',lockFee='50000',settleFee='50000'))
        tx = self.sign(self.source())
        with self.assertRaises(ValueError):
            c.send(c.s,'extensionQuote',**c.fields)
        with patch.object(self.f.wallet,'owner_did',c.s), self.assertRaises(ValueError):
            self.submit(tx)
        with patch.object(c.market,'_team_funds',{}), self.assertRaises(ValueError):
            self.act('extensionQuote')
        for key in (*c.fields,'extra'):
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.submit(tx,**{key:'11'*32})
        for col in ('signature','proof'):
            with c.c.db:
                c.c.db.execute("UPDATE orders SET "+col+"='00' WHERE id=?",(c.id,))
            with self.subTest(col=col), self.assertRaises(ValueError):
                self.submit(tx)
            if col=='signature':
                with c.c.db:
                    c.c.db.execute('UPDATE orders SET signature=NULL WHERE id=?',(c.id,))
                with self.assertRaises(ValueError):
                    self.act('extensionQuote')
                c.prepare()
        self.assertFalse(c.node.pool)

    def test_reject_separate_refund_authority(self):
        c = self.c
        c.send(c.b,'cancel')
        c.secret = sha256(c.secret)
        c.fields['secretHash'] = sha256(c.secret).hex()
        self.f.wallet.refund_key = sha256(Key.generate().pubkey)
        with self.assertRaisesRegex(ValueError,'原买家签退'):
            self.order()

    def test_reject_unsigned_malformed_altered_and_cross_order(self):
        source = self.source()
        tx = self.sign(source)
        for raw in ('',None,'a','0a',tx.serialize().hex().upper(),tx.serialize().hex()+'00','af'*16001):
            with self.subTest(length=len(raw or '')), self.assertRaises(ValueError):
                self.submit(tx,raw=raw)
        with self.assertRaises(ValueError):
            self.submit(tx,txId='aa'*32)
        sig = bytearray(tx.inputs[0].script)
        sig[150] ^= 1
        for other in (tx.with_script(0,b''),tx.with_script(0,bytes(sig)),
                      self.sign(source,sequence=0xfffffffe),self.sign(source,locktime=1),
                      self.sign(source,expiry=200),self.sign(source,version=1)):
            with self.subTest(txid=other.txid), self.assertRaises(ValueError):
                self.submit(other)
        self.c.send(self.c.b,'cancel')
        self.c.secret = sha256(self.c.secret)
        self.c.fields['secretHash'] = sha256(self.c.secret).hex()
        self.order()
        with self.assertRaisesRegex(ValueError,'成交摘要'):
            self.submit(tx)
        self.assertFalse(self.c.node.pool)

    def test_reject_nonstandard_payment_change_note_and_fee(self):
        source = self.source()
        dest = p2pqh(Key.generate().pubkey)
        for edit in (
                lambda o,c,n: [replace(o,script=dest),c,n],
                lambda o,c,n: [replace(o,amount=o.amount-1),replace(c,amount=c.amount+1),n],
                lambda o,c,n: [o,replace(c,amount=c.amount-1),n],
                lambda o,c,n: [o,replace(c,amount=c.amount+1),n],
                lambda o,c,n: [o,replace(c,script=dest),n],
                lambda o,c,n: [o,c,TxOutput(0, Record.data(b'bad').script)],
                lambda o,c,n: [o,c,n,n],
                lambda o,c,n: [o,n,c],
                lambda o,c,n: [o,c]):
            with self.subTest(edit=edit.__code__.co_firstlineno), self.assertRaises(ValueError):
                self.submit(self.sign(source,edit=edit))
        with self.assertRaisesRegex(ValueError,'最小金额'):
            self.submit(self.sign(self.source(value=1153828)))
        self.assertFalse(self.c.node.pool)
        self.submit(self.sign(self.source(value=1153829)))

    def test_inputs_source_maturity_spent_mixed_and_number(self):
        keys = [self.key, Key.generate()]
        mixed = self.source(keys=keys)
        for tx in (self.sign(mixed,keys), self.sign(self.source(n=5)), self.sign(self.source(blocks=0))):
            with self.subTest(txid=tx.txid), self.assertRaises(ValueError):
                self.submit(tx)
        reward = self.sign(self.source(reward=True,blocks=99))
        with self.assertRaisesRegex(ValueError,'成熟'):
            self.submit(reward)
        source = self.source()
        tx = self.sign(source)
        self.c.node.broadcast(Transaction([TxInput(source.txid,0)],[TxOutput(50000,self.f.plain)]))
        with self.assertRaises(ValueError):
            self.submit(tx)
        self.c.node.mine()
        with self.assertRaises(ValueError):
            self.submit(tx)
        self.submit(reward)

    def test_preflight_failure_rollback_and_payment_race(self):
        c = self.c
        tx = self.sign(self.source())
        c.node.allowed = False
        with self.assertRaisesRegex(ValueError,'预检'):
            self.submit(tx)
        self.assertFalse(c.c.db.execute('SELECT * FROM team_inputs').fetchall())
        self.assertFalse(c.c.db.execute('SELECT * FROM order_funding').fetchall())
        c.node.allowed = True
        self.source(keys=[self.f.wallet.signer])
        local = self.act('lock')
        self.assertEqual(local['status'],'fundingPending')
        with self.assertRaisesRegex(ValueError,'已有备款'):
            self.submit(tx)
        self.assertEqual(list(c.node.pool),[local['txId']])

    def test_reserved_inputs_cannot_be_used_twice(self):
        c = self.c
        source = self.source(keys=[self.f.wallet.signer])
        target = c.market.team_funds[c.s].address
        quote = self.f.quote(target,'50000')
        c.node.timeout = True
        self.assertEqual(self.f.send(target,'50000',quote['quoteId'])['status'],'unknown')
        c.node.timeout = False
        with self.assertRaisesRegex(ValueError,'预留'):
            self.submit(self.sign(source,[self.f.wallet.signer]))
        self.assertFalse(c.node.pool)

    def test_exact_funding_confirm_then_cancel(self):
        c = self.c
        tx = self.sign(self.source(value=1150000))
        self.submit(tx)
        c.node.mine()
        self.assertEqual(self.f.summary(c.b)['reserved'],'1100000')
        c.send(c.b,'cancel')
        summary = self.f.summary(c.b)
        self.assertEqual((summary['ordinary'],summary['market'],summary['reserved']),('0','1100000','0'))
        with self.assertRaises(ValueError):
            self.submit(tx)

    def test_four_inputs_idempotent_lock_and_refund(self):
        c = self.c
        tx = self.sign(self.source(n=4,value=300000))
        other = self.sign(self.source())
        before = c.node.sent
        receipt = self.submit(tx)
        self.assertEqual(receipt,dict(status='fundingPending',txId=tx.txid))
        self.assertEqual(self.submit(tx),receipt)
        with self.assertRaises(ValueError):
            self.act('extensionQuote')
        with self.assertRaises(ValueError):
            self.submit(other)
        self.assertEqual(self.act('lock'),receipt)
        self.assertEqual(c.node.sent,before+1)
        self.assertEqual(self.f.summary(c.b)['pending'],'1100000')
        c.node.mine()
        self.assertEqual(self.submit(tx),receipt)
        summary = self.f.summary(c.b)
        self.assertEqual((summary['available'],summary['reserved']),('0','1100000'))
        lock = self.act('lock')
        self.assertEqual(c.node.pool[lock['txId']].inputs[0].txid,tx.txid)
        with self.assertRaises(ValueError):
            self.submit(tx)
        c.node.mine(36)
        with self.assertRaises(ValueError):
            c.send(c.b,'refund')
        c.node.mine()
        c.send(c.b,'refund')
        c.node.mine()
        self.assertEqual(c.state()['status'],'refunded')
        summary = self.f.summary(c.b)
        self.assertEqual((summary['ordinary'],summary['market'],summary['reserved']),('0','1000000','0'))

    def test_unknown_restart_identical_retry_and_reorg(self):
        c = self.c
        tx = self.sign(self.source())
        c.node.timeout = True
        with self.assertRaisesRegex(ValueError,'结果未知'):
            self.submit(tx)
        c.node.timeout = False
        c.market.team_funds = {d:Funds(c.c,w) for d,w in c.market.wallets.items()}
        f = c.market.team_funds[c.b]
        self.assertEqual(f.summary(c.b)['unresolved'],[dict(txId=tx.txid,purpose='lock')])
        with self.assertRaises(ValueError):
            c.market.team_funds[c.s].retry(tx.txid)
        with patch.object(f.wallet.signer,'sign',side_effect=AssertionError):
            self.assertEqual(f.retry(tx.txid)['status'],'pending')
            self.assertEqual(c.node.pool[tx.txid].serialize(),tx.serialize())
            self.assertEqual(f.retry(tx.txid)['status'],'pending')
            c.node.mine()
            self.assertEqual(f.retry(tx.txid)['status'],'confirmed')
            c.node.blocks.popitem()
            self.assertEqual(f.retry(tx.txid)['status'],'pending')

    def test_unknown_cancel_blocks_replay(self):
        c = self.c
        tx = self.sign(self.source())
        c.node.timeout = True
        with self.assertRaisesRegex(ValueError,'结果未知'):
            self.submit(tx)
        c.node.timeout = False
        c.send(c.b,'cancel')
        self.assertFalse(self.f.summary(c.b)['unresolved'])
        with self.assertRaises(ValueError):
            self.f.retry(tx.txid)
        self.assertFalse(c.node.pool)


@unittest.skipUnless(os.environ.get('XCHAIN_BIN'),'设置 XCHAIN_BIN 运行真实隔离节点')
class IsolatedExtensionTests(unittest.TestCase):
    def test_external_payer_market_buyer_original_lock_and_claim(self):
        root = self.enterContext(temporary_root())
        rpc = self.enterContext(node(Path(os.environ['XCHAIN_BIN']),root))
        self.assertFalse(rpc.call('getnetworkinfo')['networkactive'])
        box = Sandbox(rpc,root)
        chain = box.chain
        self.addCleanup(chain.close)
        op = Operator(chain,Key.generate(),root/'op.db')
        self.addCleanup(op.vault.close)
        market = Market(chain,box.wallets,op.signer.pubkey,op.hold)
        market.team_funds = {d:Funds(chain,w) for d,w in box.wallets.items()}
        seller,buyer,_ = box.wallets
        b,s = market.team_funds[buyer], market.team_funds[seller]
        key = Key.generate()
        block, = rpc.call('generatetoaddress',1,address(key.pubkey))
        box.mine(99)
        chain.sync()
        source = chain.tx(rpc.call('getblock',block,1)['tx'][0])
        sale = dict(seller=seller,fingerprint='stream-v1:'+'02'*32,mode='bundle',delivery='key',license='use')
        listing = dict(type='list',price='1000000',title='临时样本',level='processed',summary='测试',tags=[],**sale)
        lid = market.submit(seller,listing,{})['listingId']
        oid = market.submit(buyer,dict(sale,type='buy',listingId=lid,buyer=buyer,amount='1000000'),
                            dict(maxTotal='1150000'))['orderId']
        secret = bytes(range(32))
        fields = dict(digest='03'*32,secretHash=sha256(secret).hex(),factorHash='04'*32,packageHash='05'*32)
        def act(actor,action,**info):
            return market.transfer(actor,dict(actor=actor,action=action,tradeId=oid,**info))
        custody = act(seller,'custodyKey')['custodyKey']
        act(seller,'seal',envelope=seal(custody,oid,fields,secret),**fields)
        act(buyer,'verify',**fields)
        proposal = act(buyer,'extensionQuote',**fields)['proposal']
        with patch.object(b.wallet.signer,'sign',side_effect=AssertionError):
            tx = signed(proposal,b.account,source,[key])
            receipt = act(buyer,'extensionFund',**fields,**params(tx))
            self.assertEqual(receipt,dict(status='fundingPending',txId=tx.txid))
            self.assertEqual(act(buyer,'lock',**fields),receipt)
        self.assertEqual(rpc.call('getrawtransaction',tx.txid,False),tx.serialize().hex())
        box.mine()
        self.assertEqual(rpc.get_output(tx.txid,1),TxOutput(50*COIN-1150000,p2pqh(key.pubkey)))
        self.assertEqual(b.summary(buyer)['reserved'],'1100000')
        lock = act(buyer,'lock',**fields)
        box.mine(6)
        op.tick()
        box.mine()
        self.assertEqual(s.summary(seller)['market'],'1000000')
        self.assertEqual(chain.tx(lock['txId']).inputs[0].txid,tx.txid)
        self.assertEqual(b.summary(buyer)['available'],'0')
        self.assertEqual(act(buyer,'open')['secret'],secret.hex())
        self.assertTrue(rpc.call('verifychain',4,0))
        self.assertFalse(rpc.call('getrawmempool'))


if __name__=='__main__':
    unittest.main()
