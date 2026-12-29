"""统一钱包的离线边界、回滚及临时真实节点测试，不访问团队链或用户账户。"""
import json
import os
import unittest
from pathlib import Path
from unittest.mock import patch

from xchain import COIN, Key, Transaction, TxInput, TxOutput, address, p2pqh, script_address, sha256
from xchain.protocol import Account, Record
from xchain.transaction import MAX_MONEY
from chain import Chain
from claimant import Operator
from custody import seal
from market import Market, Wallet, register
from sandbox import node, temporary_root
from team_funds import Funds, FundingPending
from terms import commitment
import test_market


class WalletNode(test_market.Node):
    def call(self, method, *args):
        if method == 'getrawtransaction' and len(args) == 2:
            return self.pool[args[0]].serialize().hex()
        return super().call(method, *args)

    def get_outputs(self, points, *, include_mempool=True):
        return tuple(self.get_output(*p, include_mempool=include_mempool) for p in points)


class UnifiedFundsTests(unittest.TestCase):
    def setUp(self):
        case = self.case = test_market.MarketTests()
        self.addCleanup(case.doCleanups)
        with patch.object(test_market, 'Node', WalletNode):
            case.setUp()
        self.chain, self.client = case.c, case.node
        self.buyer, self.seller = case.b, case.s
        self.f = Funds(case.c, case.market.wallets[case.b])
        self.g = Funds(case.c, case.market.wallets[case.s])

    def receive(self, n=2000000, script=None):
        tx = Transaction((TxInput('32'*32, self.client.sent),),
                         (TxOutput(n, script or self.f.plain),))
        self.client.broadcast(tx)
        self.client.mine()
        return tx

    def pay(self, target=None, value='1000000'):
        target = target or self.g.address
        q = self.f.quote(target, value)
        return self.f.send(target, value, q['quoteId'])

    def test_unit_dust_fee_pending_confirmed(self):
        self.receive()
        q = self.f.quote(self.g.address, '1000000')
        self.assertEqual((q['amount'], q['fee'], q['change'], q['total']),
                         ('1000000', '3885', '996115', '1003885'))
        sent = self.pay()
        self.assertEqual(sent['status'], 'pending')
        self.assertEqual(self.f.summary(self.buyer)['pending'], '996115')
        self.assertEqual(self.g.summary(self.seller)['pending'], '1000000')
        self.assertEqual(self.f.summary(self.buyer)['history'][0]['amount'], '-1003885')
        self.assertEqual(self.g.summary(self.seller)['available'], '0')
        self.assertEqual(self.f.send(self.g.address, '1000000', q['quoteId']), sent)
        self.client.mine()
        self.assertEqual(self.f.summary(self.buyer)['available'], '996115')
        self.assertEqual(self.g.summary(self.seller)['available'], '1000000')
        self.assertEqual(self.g.summary(self.seller)['history'][0]['confirmations'], 1)
        self.assertEqual(self.f.send(self.g.address, '1000000', q['quoteId'])['status'], 'confirmed')
        self.assertEqual(self.f.retry(sent['txId'])['status'], 'confirmed')

    def test_strict_amount_network_dust_addresses_and_ownership(self):
        self.receive()
        for value in ('0', '-1', '3828', '1.0', '1e5', '012345', 5000, True, None, str(MAX_MONEY+1)):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.f.quote(self.g.address, value)
        for addr in (self.f.address, self.f.market_address, self.g.address[:-1], 'abc', None,
                     self.g.address.upper()[:20]+self.g.address[20:], script_address(b'unknown'),
                     script_address(self.g.account.credential)):
            with self.subTest(addr=addr), self.assertRaises(ValueError):
                self.f.quote(addr, '100000')
        self.assertEqual(self.f.quote(self.g.address, '3829')['fee'], '3885')
        self.assertEqual(self.f.quote(self.g.market_address, '3827')['fee'], '3883')
        with self.assertRaises(ValueError):
            self.f.summary(self.seller)
        self.f.wallet.signer = self.g.wallet.signer
        with self.assertRaises(ValueError):
            self.f.quote(self.g.address, '100000')

    def test_rounding_dust_change_and_stale_quote(self):
        self.receive(1010000)
        exact = self.f.quote(self.g.address, '1006161')
        dust = self.f.quote(self.g.address, '1006160')
        self.assertEqual((exact['fee'], dust['fee'], dust['change']), ('3839', '3840', '0'))
        q = self.f.quote(self.g.address, '1000000')
        with patch.object(self.f.wallet.signer, 'sign', side_effect=AssertionError):
            with self.assertRaises(ValueError):
                self.f.send(self.g.address, '999999', q['quoteId'])
            self.client.fee_rate = 0.00002
            with self.assertRaises(ValueError):
                self.f.send(self.g.address, '1000000', q['quoteId'])
            self.client.fee_rate = 0.01
            with self.assertRaises(ValueError):
                self.f.quote(self.g.address, '1000000')

    def test_quote_refreshes_tip_and_fee_once_without_signing(self):
        self.receive()
        old = self.f.quote(self.g.address, '1000000')
        plan = self.f._plan
        def advance(*args):
            result = plan(*args)
            if self.client.fee_rate == 0.00001:
                self.client.mine()
                self.client.fee_rate = 0.00002
            return result
        with patch.object(self.f, '_plan', side_effect=advance) as attempts, \
             patch.object(self.f.wallet.signer, 'sign', side_effect=AssertionError), \
             patch.object(self.client, 'broadcast', side_effect=AssertionError):
            fresh = self.f.quote(self.g.address, '1000000')
            self.assertEqual(attempts.call_count, 2)
            self.assertEqual(fresh['fee'], '7770')
            self.assertNotEqual(fresh['quoteId'], old['quoteId'])
            self.assertEqual(self.chain.tip, self.client.rules()['tip'])

    def test_quote_discards_input_spent_during_estimate(self):
        coin = self.receive()
        spend = Transaction((TxInput(coin.txid, 0),), (TxOutput(1500000, self.g.plain),))
        plan = self.f._plan
        def change_pool(*args):
            result = plan(*args)
            self.client.pool[spend.txid] = spend
            return result
        with patch.object(self.f, '_plan', side_effect=change_pool) as attempts, \
             self.assertRaisesRegex(ValueError, '余额不足'):
            self.f.quote(self.g.address, '1000000')
        self.assertEqual(attempts.call_count, 2)

    def test_quote_bounded_refresh_and_no_send_retry(self):
        self.receive()
        q = self.f.quote(self.g.address, '1000000')
        plan = self.f._plan
        def churn(*args):
            self.client.mine()
            return plan(*args)
        with patch.object(self.f, '_plan', side_effect=churn) as attempts, \
             patch.object(self.f.wallet.signer, 'sign', side_effect=AssertionError), \
             patch.object(self.client, 'broadcast', side_effect=AssertionError):
            with self.assertRaisesRegex(ValueError, '尚未转账'):
                self.f.quote(self.g.address, '1000000')
            self.assertEqual(attempts.call_count, 2)
            attempts.reset_mock()
            with self.assertRaisesRegex(ValueError, '链尖'):
                self.f.send(self.g.address, '1000000', q['quoteId'])
            attempts.assert_called_once()
        for error in (ValueError('交易池或链尖已变化，请刷新'), TimeoutError()):
            with patch.object(self.f, '_outputs', side_effect=error) as read, self.assertRaises(type(error)):
                self.f.quote(self.g.address, '1000000')
            read.assert_called_once()

    def test_missing_inputs_and_tip_advance_or_preflight_failure(self):
        self.receive()
        with patch.object(self.client, 'get_outputs', return_value=()), self.assertRaises(ValueError):
            self.f.summary(self.buyer)
        self.client.allowed = False
        with self.assertRaises(ValueError):
            self.pay()
        self.client.allowed = True
        preflight = self.client.preflight
        def changed(tx):
            self.client.mine()
            return preflight(tx)
        with patch.object(self.client, 'preflight', changed), self.assertRaisesRegex(ValueError, '链尖'):
            self.pay()
        self.assertFalse(self.client.pool)
        self.assertEqual(self.f.summary(self.buyer)['available'], '2000000')

    def test_unknown_only_same_bytes_retry_after_restart(self):
        self.receive()
        self.client.timeout = True
        q = self.f.quote(self.g.address, '1000000')
        transfer = self.pay()
        self.assertEqual(transfer['status'], 'unknown')
        self.client.timeout = False
        f = Funds(self.chain, self.f.wallet)
        balance = f.summary(self.buyer)
        self.assertEqual((balance['available'], balance['reserved']), ('0','2000000'))
        self.assertEqual(balance['unresolved'], [dict(txId=transfer['txId'], purpose='send')])
        self.assertEqual(f.send(self.g.address, '1000000', q['quoteId']), transfer)
        with self.assertRaises(ValueError):
            f.send(self.g.address, '1000001', q['quoteId'])
        with self.assertRaises(ValueError):
            self.g.retry(transfer['txId'])
        with patch.object(f.wallet.signer, 'sign', side_effect=AssertionError):
            self.assertEqual(f.retry(transfer['txId'])['status'], 'pending')
            self.assertEqual(f.retry(transfer['txId'])['status'], 'pending')
            self.assertEqual(list(self.client.pool), [transfer['txId']])
            self.client.mine()
            self.assertEqual(f.retry(transfer['txId'])['status'], 'confirmed')
            self.client.blocks.popitem()
            self.assertEqual(f.summary(self.buyer)['available'], '0')
            self.assertEqual(f.retry(transfer['txId'])['status'], 'pending')

    def test_unknown_accepted_or_conflicting_inputs(self):
        tx = self.receive()
        def accepted(raw):
            self.client.pool[raw.txid] = raw
            raise TimeoutError
        with patch.object(self.client, 'broadcast', accepted):
            sent = self.pay()
        self.assertEqual(sent['status'], 'unknown')
        self.assertEqual(self.f.retry(sent['txId'])['status'], 'pending')
        self.client.pool.clear()
        self.client.broadcast(Transaction([TxInput(tx.txid,0)], [TxOutput(10000,self.g.plain)]))
        with self.assertRaises(ValueError):
            self.f.retry(sent['txId'])
        self.client.mine()
        self.assertEqual(self.f.retry(sent['txId'])['status'], 'conflict')

    def test_cancelled_order_after_lost_funding_response(self):
        self.receive()
        original = self.client.broadcast
        def accepted(tx):
            original(tx)
            raise TimeoutError
        order = json.loads(self.chain.db.execute('SELECT body FROM orders WHERE id=?',
                                                  (self.case.id,)).fetchone()[0])
        note = Record.data_hash(commitment('order', order))
        with patch.object(self.client, 'broadcast', accepted), self.assertRaisesRegex(ValueError, '结果未知'):
            self.f.fund(1100000, 'lock', note)
        self.assertEqual(len(self.client.pool), 1)
        self.client.mine()
        self.assertEqual(self.f.summary(self.buyer)['reserved'], '1100000')
        self.case.send(self.buyer, 'cancel')
        self.assertEqual(self.f.summary(self.buyer)['reserved'], '0')
        self.assertEqual(self.f.summary(self.buyer)['available'], '1950000')

    def test_maturity_and_pool_children(self):
        tx = Transaction([TxInput('00'*32, 0xffffffff)], [TxOutput(500000, self.f.plain)])
        self.client.broadcast(tx)
        self.client.mine(99)
        self.assertEqual(self.f.summary(self.buyer)['available'], '0')
        self.client.mine()
        self.assertEqual(self.f.summary(self.buyer)['available'], '500000')
        transfer = self.pay(value='100000')
        self.client.broadcast(Transaction([TxInput(transfer['txId'],0)], [TxOutput(60000,self.g.plain)]))
        balance = self.g.summary(self.seller)
        self.assertEqual(balance['pending'], '60000')
        self.assertEqual(sum(int(t['amount']) for t in balance['history'] if t['height'] is None),60000)
        self.client.mine()
        self.assertEqual(self.g.summary(self.seller)['available'], '60000')

    def test_publish_fee_split_and_retry_without_second_charge(self):
        self.receive()
        with self.assertRaises(FundingPending) as first:
            self.f.fund(50000, 'publish')
        with self.assertRaises(FundingPending):
            self.f.fund(50000, 'publish')
        self.assertEqual(len(self.client.pool), 1)
        self.client.mine()
        self.assertEqual(self.f.fund(50000, 'publish').txid, first.exception.txid)
        record = dict(type='statement', author=self.buyer,
                      fingerprint=self.case.buy['fingerprint'], text='已核对')
        self.assertEqual(self.case.market.submit(self.buyer, record, {})['status'], 'pending')
        self.client.mine()
        self.assertEqual(self.f.summary(self.buyer)['available'], '1900000')
        self.client.blocks.popitem()
        self.assertEqual(self.f.summary(self.buyer)['reserved'], '50000')

    def test_lock_note_reuse_and_market_reservation(self):
        self.receive()
        note = Record.data(b'bound')
        coin = self.f.fund(1100000, 'lock', note)
        self.assertEqual(self.f.fund(1100000, 'lock', note), coin)
        self.client.mine()
        self.assertEqual(self.f.fund(1100000, 'lock', note), coin)
        self.assertEqual(self.f.summary(self.buyer)['reserved'], '1100000')
        with self.assertRaises(ValueError):
            self.f.fund(1100001, 'lock', note)
        with self.assertRaises(ValueError):
            self.pay()
        self.chain.db.execute('INSERT INTO order_funding VALUES (?,?,0)',(self.case.id,coin.txid))
        self.case.send(self.buyer, 'cancel')
        self.assertEqual(self.f.summary(self.buyer)['available'], '1950000')


class LocalOrderRecoveryTests(unittest.TestCase):
    def setUp(self):
        c = self.case = test_market.MarketTests()
        self.addCleanup(c.doCleanups)
        with patch.object(test_market, 'Node', WalletNode):
            c.setUp()
        c.send(c.b,'cancel')
        self.connect()
        c.id = c.market.submit(c.b,c.buy,dict(maxTotal='1150000'))['orderId']
        c.prepare()
        c.node.broadcast(Transaction([TxInput('51'*32,0)],[TxOutput(2000000,self.f.plain)]))
        c.node.mine()

    def connect(self):
        c = self.case
        c.market.team_funds = {d: Funds(c.c,w) for d,w in c.market.wallets.items()}
        self.f = c.market.team_funds[c.b]

    def lost(self, legacy=False):
        c = self.case
        c.node.timeout = True
        with self.assertRaisesRegex(ValueError,'广播结果未知'):
            c.send(c.b,'lock',**c.fields)
        c.node.timeout = False
        tid,raw = c.c.db.execute("SELECT id,raw FROM team_transfers WHERE purpose='lock'").fetchone()
        self.assertEqual(tuple(c.c.db.execute('SELECT * FROM order_funding').fetchone()),(c.id,tid,0))
        self.assertFalse(c.node.pool)
        self.assertTrue(c.state()['fundingPending'])
        if legacy:
            # 旧版本在超时前只保留 team_transfers 与输入，缺少订单映射。
            with c.c.db:
                c.c.db.execute('DELETE FROM order_funding WHERE id=?',(c.id,))
        self.connect()
        self.assertEqual(self.f.summary(c.b)['unresolved'],[dict(txId=tid,purpose='lock')])
        return tid,raw

    def cancelled(self, seller, legacy=False):
        c = self.case
        tid,raw = self.lost(legacy)
        before = c.node.sent
        c.send(c.s if seller else c.b,'cancel')
        self.connect()
        view = self.f.summary(c.b)
        self.assertEqual((view['available'],view['reserved'],view['unresolved']),('0','2000000',[]))
        with self.assertRaisesRegex(ValueError,'取消'):
            self.f.retry(tid)
        self.assertEqual(c.node.sent,before)
        # 原交易仍可能迟到。若已入块，取消的自转仍归买家，不会再锁款。
        c.node.pool[tid] = Transaction.parse(raw)
        c.node.mine()
        self.assertEqual(self.f.retry(tid)['status'],'confirmed')
        self.assertEqual(self.f.summary(c.b)['available'],'1950000')
        self.assertEqual(c.node.sent,before)

    def test_cancelled_by_buyer_blocks_local_retry(self):
        self.cancelled(False)

    def test_cancelled_by_seller_blocks_legacy_retry(self):
        self.cancelled(True,legacy=True)

    def test_legacy_retry_relinks_original_and_can_lock(self):
        c = self.case
        tid,raw = self.lost(legacy=True)
        with patch.object(self.f.wallet.signer,'sign',side_effect=AssertionError):
            self.assertEqual(self.f.retry(tid),dict(txId=tid,status='pending'))
            self.assertEqual(c.node.pool[tid].serialize(),raw)
            self.assertEqual(c.state()['termsTxId'],tid)
        c.node.mine()
        lock = c.send(c.b,'lock',**c.fields)
        self.assertEqual(c.node.pool[lock['txId']].inputs[0].txid,tid)

    def test_signature_proof_and_cancellation_rechecked_before_broadcast(self):
        c = self.case
        tid,_ = self.lost()
        proof = c.c.db.execute('SELECT proof FROM orders WHERE id=?',(c.id,)).fetchone()[0]
        with c.c.db:
            c.c.db.execute("UPDATE orders SET proof='00' WHERE id=?",(c.id,))
        with self.assertRaises(ValueError):
            self.f.retry(tid)
        with c.c.db:
            c.c.db.execute('UPDATE orders SET proof=? WHERE id=?',(proof,c.id))
        original = c.node.preflight
        def cancel(tx):
            c.send(c.s,'cancel')
            return original(tx)
        with patch.object(c.node,'preflight',cancel), self.assertRaisesRegex(ValueError,'取消'):
            self.f.retry(tid)
        self.assertFalse(c.node.pool)

    def test_initial_bind_rolls_back_all_reservations_on_cancel(self):
        c = self.case
        original = c.node.preflight
        def cancel(tx):
            c.send(c.b,'cancel')
            return original(tx)
        with patch.object(c.node,'preflight',cancel), self.assertRaisesRegex(ValueError,'取消'):
            c.send(c.b,'lock',**c.fields)
        for table in ('team_inputs','team_transfers','order_funding'):
            self.assertFalse(c.c.db.execute('SELECT 1 FROM '+table).fetchone())
        self.assertEqual(self.f.summary(c.b)['available'],'2000000')
        self.assertFalse(c.node.pool)


@unittest.skipUnless(os.environ.get('XCHAIN_BIN'), '设置本机 XCHAIN_BIN 运行无外部连接的真实隔离节点')
class IsolatedTeamFundsTests(unittest.TestCase):
    def test_dual_script_sign_register_market_funding_claim_spend(self):
        root = self.enterContext(temporary_root())
        rpc = self.enterContext(node(Path(os.environ['XCHAIN_BIN']), root))
        self.assertFalse(rpc.call('getnetworkinfo')['networkactive'])
        def wallet():
            a, b, c = (Key.generate() for _ in range(3))
            return Wallet('临时用户', Account.public(a.pubkey,b.pubkey,c.pubkey), a, None)
        buyer, seller = wallet(), wallet()
        sink = address(Key.generate().pubkey)
        mine = lambda count=1: rpc.call('generatetoaddress',count,sink)
        for w in (buyer,seller):
            rpc.call('generatetoaddress',1,address(w.signer.pubkey))
        mine(99)
        chain = Chain(rpc, root/'ledger.db', (buyer.account, seller.account))
        self.addCleanup(chain.close)
        b, s = Funds(chain,buyer), Funds(chain,seller)
        for w in (buyer,seller):
            with self.assertRaises(FundingPending):
                register(chain,w,50000)
        mine()
        did, sid = register(chain,buyer,50000), register(chain,seller,50000)
        mine()
        op = Operator(chain,Key.generate(),root/'custody.db')
        self.addCleanup(op.vault.close)
        m = Market(chain,{did:buyer, sid:seller},op.signer.pubkey,op.hold)
        initial = 50*COIN - 200000
        self.assertEqual(b.summary(did)['available'], str(initial))
        self.assertEqual(s.summary(sid)['available'], str(initial))

        def transfer(funds, destination, amount):
            quote = funds.quote(destination, str(amount))
            result = funds.send(destination, str(amount), quote['quoteId'])
            self.assertEqual(result['status'],'pending')
            tid = result['txId']
            raw = bytes.fromhex(rpc.call('getrawtransaction', tid, False))
            self.assertEqual(int(quote['fee']),len(raw))
            return int(quote['fee']), Transaction.parse(raw)

        fee, tx = transfer(b, s.address, 1000000)
        self.assertEqual(fee, 3885)
        self.assertEqual(s.summary(sid)['pending'], '1000000')
        mine()
        self.assertEqual(s.summary(sid)['available'],str(initial+1000000))
        self.assertEqual(b.summary(did)['available'],str(initial-1000000-fee))

        sale = dict(seller=sid,fingerprint='stream-v1:'+'02'*32,mode='bundle',delivery='key',license='use')
        listing = dict(type='list',price='1000000',title='临时样本',level='processed',summary='测试',tags=[],**sale)
        receipt = m.submit(sid,listing,{})
        self.assertFalse(rpc.call('getrawmempool'))
        order = m.submit(did,dict(sale,type='buy',listingId=receipt['listingId'],buyer=did,amount='1000000'),
                         dict(maxTotal='1150000'))
        secret = bytes(range(32))
        fields = dict(digest='03'*32,secretHash=sha256(secret).hex(),factorHash='04'*32,packageHash='05'*32)
        def act(actor, action, **info):
            return m.transfer(actor,dict(actor=actor,action=action,tradeId=order['orderId'],**info))
        key = act(sid,'custodyKey')['custodyKey']
        act(sid,'seal',envelope=seal(key,order['orderId'],fields,secret),**fields)
        act(did,'verify',**fields)
        self.assertEqual(act(did,'lock',**fields)['status'],'fundingPending')
        mine()
        self.assertEqual(b.summary(did)['reserved'],'1100000')
        self.assertEqual(act(did,'lock',**fields)['status'],'pending')
        mine(6)
        op.tick()
        mine()
        self.assertEqual(s.summary(sid)['market'],'1000000')
        self.assertEqual(b.summary(did)['available'],str(initial-1000000-fee-1150000))

        # 合并来自普通收款、市场领取和两种脚本的输入，再给对方市场地址付款。
        seller_total = initial + 2000000
        fee, tx = transfer(s, b.market_address, seller_total-100000)
        self.assertEqual(len(tx.inputs),3)
        mine()
        self.assertEqual(b.summary(did)['market'],str(seller_total-100000))
        self.assertEqual(s.summary(sid)['available'],str(100000-fee))
        self.assertEqual(s.summary(sid)['market'],'0')
        self.assertTrue(rpc.call('verifychain',4,0))
        self.assertFalse(rpc.call('getrawmempool'))


if __name__ == '__main__':
    unittest.main()
