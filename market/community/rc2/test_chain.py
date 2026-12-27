"""离线检验提交和重放边界。合成交易及区块，不替代真实节点的验签检查。"""
import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Barrier
from unittest.mock import patch
from dataclasses import replace
from pathlib import Path

from xchain import Key, RPCError, Transaction, TxInput, TxOutput, p2pqh, sha256
from xchain.protocol import Account, CREDENTIAL, Coin, Grant, Payment, Record, split
from chain import Chain, GENESIS
from team import CHECKPOINT, HISTORY, check_team, replay


class Replay:
    network, genesis, allowed, timeout = 'xctest2', None, True, False

    def __init__(self):
        self.blocks = {GENESIS: ()}
        self.pool = {}
        self.sent = 0

    def rules(self):
        return dict(next_height=len(self.blocks), tip=next(reversed(self.blocks)), network=self.network, genesis=GENESIS)

    def get_blocks(self, heights):
        keys=list(self.blocks)
        return tuple(dict(height=h,block_hash=keys[h],previous_hash=keys[h-1],
                          transactions=tuple(self.blocks[keys[h]].values()),
                          network=self.network,genesis=GENESIS,tip=keys[-1]) for h in heights)

    def call(self, method, *args):
        if method == 'getblockhash':
            return list(self.blocks)[args[0]]
        if method == 'getbestblockhash':
            return self.rules()['tip']
        if method == 'getblock':
            key = args[0]
            h = list(self.blocks).index(key)
            return dict(height=h, hash=key, confirmations=len(self.blocks)-h,
                        previousblockhash=list(self.blocks)[h-1], tx=list(self.blocks[key]))
        if method == 'getrawtransaction':
            txid, _, key = args
            return self.blocks[key][txid].serialize().hex()
        if method == 'getrawmempool':
            return list(self.pool)
        raise AssertionError(method)

    def get_output(self, txid, n, *, include_mempool=True):
        candidates=list(self.blocks.values())[1:]
        if include_mempool:
            candidates.append(self.pool)
        if any((i.txid,i.vout)==(txid,n) for b in candidates for tx in b.values() for i in tx.inputs):
            return None
        return next((b[txid].outputs[n] for b in candidates if txid in b), None)

    def get_outputs(self, points):
        return tuple(self.get_output(*p) for p in points)

    def preflight(self, tx):
        return dict(allowed=self.allowed, txid=tx.txid)

    def broadcast(self, tx):
        self.sent += 1
        if self.timeout:
            raise TimeoutError
        self.pool[tx.txid] = tx
        return tx.txid

    def mine(self, count=1):
        for _ in range(count):
            self.blocks[sha256(str(list(self.blocks)+list(self.pool)).encode()).hex()] = self.pool
            self.pool = {}


class ChainTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.operator, self.buyer, pc, card = [Key.generate() for _ in range(4)]
        self.account = Account.public(self.buyer.pubkey, pc.pubkey, card.pubkey)
        self.client = Replay()
        tx = Transaction([TxInput('01'*32,0)], [TxOutput(200000, self.account.lock)])
        self.client.pool[tx.txid] = tx
        self.client.mine()
        self.coin = Coin.at(tx)
        self.secret = bytes(range(32))
        self.pay = Payment(2, sha256(self.operator.pubkey), self.account.keys[0], self.account.lock,
                           sha256(self.secret), split([(p2pqh(pc.pubkey),100000)]), 50000)
        self.open = lambda: Chain(self.client, Path(tmp.name)/'index.db', [self.account])
        self.c = self.open()
        self.addCleanup(self.c.close)

    def lock(self, **changes):
        return self.c.lock('l', replace(self.pay, **changes), self.coin, self.buyer, 50000, self.account)

    def test_timeout_does_not_repeat_or_change_terms(self):
        self.client.allowed = False
        with self.assertRaises(ValueError):
            self.lock()
        self.assertIsNone(self.c.status('l'))
        self.client.allowed, self.client.timeout = True, True
        with self.assertRaises(TimeoutError):
            self.lock()
        self.assertEqual(self.c.status('l')['status'], 'unknown')
        self.assertEqual(self.lock(), self.c.status('l')['txId'])
        self.assertEqual(self.client.sent, 1)
        self.client.mine()
        self.c.sync()
        self.assertEqual(self.c.status('l')['status'], 'expired')
        with self.assertRaises(ValueError):
            self.lock(block=3, secret_hash=sha256(b'other'))
        self.client.timeout = False
        self.lock(block=3)
        self.assertEqual(self.c.status('l')['status'], 'pending')
        self.assertEqual(self.c.funding('l'), self.coin)
        self.assertEqual(self.client.sent, 2)

    def test_restart_reorg_and_external_settlement(self):
        other = self.open()
        self.addCleanup(other.close)
        lock = self.lock()
        self.client.mine(5)
        other.sync()
        self.assertEqual(other.index.payments[lock], 'locked')
        with self.assertRaises(ValueError):
            other.claim('c', 'l', self.operator, self.secret)
        self.client.mine()
        cid = other.claim('c', 'l', self.operator, self.secret)
        self.assertEqual(other.claim_history('l'),[dict(txId=cid,lockTxId=lock,height=None,blockHash=None)])
        self.assertIsNone(other.secret(lock))
        self.client.mine()
        again = self.open()
        self.addCleanup(again.close)
        self.assertEqual(again.settlement(lock)['txId'], cid)
        self.assertEqual(again.secret(lock), self.secret)
        history = again.claim_history('l')
        self.assertEqual(history,[dict(txId=cid,lockTxId=lock,height=8,blockHash=again.tip)])
        self.client.blocks.popitem()
        self.c.sync()
        self.assertEqual(self.c.status('c')['status'], 'detached')
        self.assertIsNone(self.c.settlement(lock))
        self.assertIsNone(self.c.secret(lock))
        self.assertEqual(self.c.claim_history('l'),history)
        self.assertEqual(self.c.index.payments[lock], 'locked')
        self.client.mine(30)
        with self.assertRaises(ValueError):
            self.c.refund('r', 'l', self.buyer)
        self.client.mine()
        # 锁款由其他客户端退款，即使从未在本地登记退款意图也要能发现。
        refund = self.pay.refund(Coin.at(self.c.tx(lock)), self.buyer)
        self.client.broadcast(refund)
        self.client.mine()
        self.c.sync()
        self.assertEqual(self.c.settlement(lock)['status'], 'refunded')
        self.assertIsNone(self.c.secret(lock))
        self.assertEqual(self.c.claim_history('l'),history)

    def test_independent_refund_authority_and_destination(self):
        refund, destination = Key.generate(), Key.generate()
        lock = self.lock(refund_key=sha256(refund.pubkey),refund_lock=p2pqh(destination.pubkey))
        self.client.mine(37)
        self.c.sync()
        for signer in (self.buyer, destination, self.operator):
            with self.assertRaises(ValueError):
                self.c.refund('r','l',signer)
        self.assertFalse(self.client.pool)
        tid = self.c.refund('r','l',refund)
        self.client.mine()
        self.c.sync()
        self.assertEqual(self.c.settlement(lock)['status'],'refunded')
        self.assertEqual(self.c.tx(tid).outputs,(TxOutput(100000,p2pqh(destination.pubkey)),))
        self.assertEqual(self.c.claim_history('l'),[])

    def test_signer_not_called_if_input_unavailable(self):
        with patch.object(self.buyer,'sign') as sign:
            with patch.object(self.client,'get_output',return_value=None), self.assertRaises(ValueError):
                self.lock()
            foreign = replace(self.coin,txid='ab'*32)
            with self.assertRaises(ValueError):
                self.c.lock('l',self.pay,foreign,self.buyer,50000,self.account)
            sign.assert_not_called()

    def test_never_send_after_tip_changes_during_signature_or_preflight(self):
        tx = self.pay.create(self.coin,self.buyer,50000,account=self.account)
        self.client.mine()
        with self.assertRaisesRegex(ValueError,'链尖已变化'):
            self.c.submit('stale',tx)
        def move(_):
            self.client.mine()
            return dict(allowed=True)
        with patch.object(self.client,'preflight',side_effect=move), self.assertRaisesRegex(ValueError,'链尖已变化'):
            self.c.submit('moving',tx,publication=True)
        self.assertFalse(self.client.sent)
        self.assertIsNone(self.c.status('stale'))
        self.assertIsNone(self.c.status('moving'))
        self.assertFalse(self.c.db.execute('SELECT 1 FROM rc_data').fetchone())

    def test_batch_tip_change_and_corrupt_cache(self):
        before=self.c.tip
        self.client.mine(3)
        batch=self.client.get_blocks
        with patch.object(self.client,'get_blocks',side_effect=[RPCError('tip-changed','move'),batch([2,3,4])]):
            self.c.sync()
        self.assertTrue(self.c.index.complete)
        self.assertEqual(self.c.index.tip,(4,self.c.tip))
        self.assertNotEqual(self.c.tip,before)
        self.client.mine(2)
        with patch.object(self.client,'get_blocks',return_value=batch([5])),self.assertRaises(RuntimeError):
            self.c.sync()
        self.assertEqual(self.c.height,4)
        self.assertEqual(self.c.db.execute('SELECT max(h) FROM rc_blocks').fetchone()[0],4)
        with self.c.db:
            self.c.db.execute('DELETE FROM rc_txs WHERE h=1')
        with self.assertRaisesRegex(ValueError,'不完整'):
            self.open()

    def test_migrate_cached_blocks_and_preserve_claim_evidence(self):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/'legacy'
            old=sqlite3.connect(path)
            old.executescript('''
                CREATE TABLE rc_blocks(h INTEGER PRIMARY KEY,hash TEXT NOT NULL);
                CREATE TABLE rc_sent(ref TEXT PRIMARY KEY,id TEXT UNIQUE,intent TEXT,parent TEXT,
                                     vout INTEGER,payment TEXT,seen INTEGER DEFAULT 0);
                INSERT INTO rc_sent VALUES ('order','lock','','fund',0,NULL,2);
                INSERT INTO rc_sent VALUES ('claim/order','claim','','lock',0,NULL,1);
            ''')
            old.execute('INSERT INTO rc_blocks VALUES (1,?)',(self.c.tip,))
            old.commit()
            old.close()
            migrated=Chain(self.client,path,[])
            try:
                self.assertEqual(migrated.index.tip,(1,self.c.tip))
                self.assertEqual(migrated.tx(self.coin.txid),self.c.tx(self.coin.txid))
                self.assertEqual(migrated.claim_history('order'),[
                    dict(txId='claim',lockTxId='lock',height=None,blockHash=None)])
            finally:
                migrated.close()

    def test_late_terms_persist_and_other_instance_replays(self):
        lock=self.lock()
        self.client.mine()
        grant=Grant(self.account.keys[0],self.account.keys[1],self.account.lock,100000,5,10)
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/'late'
            observers=[Chain(self.client,path,[]) for _ in range(2)]
            try:
                first=observers[0]
                self.assertIn(lock,first.index.missing)
                self.assertNotIn(lock,first.index.payments)
                terms=dict(payments=[self.pay],accounts=[self.account],grants=[grant])
                with patch.object(self.client,'get_blocks',side_effect=AssertionError):
                    self.assertEqual(first.register_descriptors(**terms),3)
                    self.assertEqual(first.register_descriptors(**terms),0)
                    observers.append(Chain(self.client,path,[]))
                    for other in observers:
                        other.sync()
                        self.assertEqual(other.accounts,(self.account,))
                        self.assertEqual(other.index.payments[lock],'locked')
                        self.assertNotIn(lock,other.index.missing)
            finally:
                for other in observers:
                    other.close()

    def test_gateway_and_claimant_sync_concurrently(self):
        start=Barrier(2,timeout=10)
        def read():
            with closing(self.open()) as c:
                for _ in range(10):
                    start.wait()
                    c.sync()
                return c.index.tip
        with ThreadPoolExecutor(max_workers=2) as pool:
            readers=[pool.submit(read) for _ in range(2)]
            self.assertEqual([r.result() for r in readers],[self.c.index.tip]*2)

    def test_wrong_network_and_unstable_tip(self):
        self.client.network = 'xcpriv'
        with self.assertRaises(ValueError):
            self.open()
        self.client.network = 'xctest2'
        old_tip = self.c.tip
        self.client.mine()
        rpc = self.client.call
        self.client.call = lambda m,*a: old_tip if m=='getbestblockhash' else rpc(m,*a)
        with self.assertRaises(RuntimeError):
            self.c.sync()
        self.assertEqual(self.c.height,1)
        self.client.call = rpc
        self.c.sync()
        self.assertEqual(self.c.height,2)

    def test_team_gate_requires_peer_checkpoint_and_history(self):
        replies=dict(getpeerinfo=[dict(addr='127.0.0.1:24690',inbound=False,subver='/XCR2Team102119/')],
                     getblockcount=180,getblockhash=CHECKPOINT,getblock={'tx':[HISTORY]},verifychain=True)
        self.client.call=lambda method,*args:replies[method]
        self.assertIs(check_team(self.client),self.client)
        peer=replies['getpeerinfo'][0]
        with self.assertRaises(ValueError):
            check_team(self.client,server_local=True)
        peer['addr']='127.0.0.1:24680'
        with self.assertRaises(ValueError):
            check_team(self.client)
        self.assertIs(check_team(self.client,server_local=True),self.client)
        for key,bad in [('inbound',True),('subver','/other/'),('addr','127.0.0.1:24681')]:
            with patch.dict(peer, {key:bad}), self.assertRaises(ValueError):
                check_team(self.client,server_local=True)
        peer['addr']='127.0.0.1:24690'
        for key,bad in [('getpeerinfo',[]),('getblockhash',GENESIS),('getblock',{'tx':[]}),('verifychain',False)]:
            good=replies[key]
            replies[key]=bad
            with self.assertRaises(ValueError):
                check_team(self.client)
            replies[key]=good

    def test_team_replay_compares_indexed_transaction_and_receipt_without_broadcast(self):
        self.client.mine(100)
        tx=Transaction([self.coin.input()], [TxOutput(150000,self.account.lock)])
        self.client.pool[tx.txid]=tx
        self.client.mine(2)
        checkpoint=self.client.call('getblockhash',102)
        tip=self.client.call('getbestblockhash')
        receipt=dict(state='confirmed',tip=tip,confirmations=2)
        def status(actual, *, block_hash):
            self.assertEqual((actual.txid,block_hash),(tx.txid,checkpoint))
            return receipt
        self.client.status=status
        with patch('team.CHECKPOINT',checkpoint),patch('team.HISTORY',tx.txid):
            self.assertEqual(replay(self.client),dict(height=103,tip=tip,transactions=2,confirmations=2,protocol_issues=0))
            for key,bad in [('tip',GENESIS),('state','detached'),('confirmations',1)]:
                with patch.dict(receipt,{key:bad}),self.assertRaises(ValueError):
                    replay(self.client)
        self.assertEqual(self.client.sent,0)

    def test_publication_requires_active_identity_and_matching_data(self):
        owner = self.account
        funding = Transaction([TxInput('02'*32, 0)], [TxOutput(CREDENTIAL+50000, p2pqh(self.buyer.pubkey))])
        credential = TxOutput(CREDENTIAL, owner.identity_lock)
        registration = Transaction([Coin.at(funding).input()], [credential, TxOutput(0, owner.registration.script)])
        payload = b'{"fingerprint":"dataset-v1:..."}'
        note = Record.data(payload)
        publication = Transaction([Coin.at(registration).input(), self.coin.input()], [credential, TxOutput(0, note.script)])
        for ref, tx in [('fund', funding), ('user', registration), ('list', publication)]:
            self.c.submit(ref, tx)
        self.client.mine()
        self.c.sync()
        self.assertEqual(self.c.status('list')['index'], 2)
        author, actual = self.c.index.records[publication.txid]
        self.assertEqual(self.c.accepted_record(publication.txid),(author,actual))
        self.assertEqual(author, registration.txid)
        self.assertTrue(actual.matches(payload))
        self.assertFalse(actual.matches(payload+b'x'))
        self.client.blocks.popitem()
        self.client.mine()
        self.c.sync()
        self.assertEqual(self.c.status('list')['status'], 'detached')
        self.assertFalse(self.c.index.identities or self.c.index.records)
        self.assertIsNone(self.c.accepted_record(publication.txid))

    def test_unrecognized_spend_never_counts_as_sale(self):
        lock = self.lock()
        self.client.mine()
        self.c.sync()
        unknown = Transaction([TxInput(lock, 0)], [TxOutput(100000, self.account.lock)])
        self.client.broadcast(unknown)
        self.client.mine()
        self.c.sync()
        self.assertEqual(self.c.settlement(lock)['status'], 'unknown')
        self.assertIsNone(self.c.secret(lock))

    def test_claim_rebroadcast_after_reorg(self):
        lock=self.lock()
        self.client.mine(6)
        claim=lambda:self.c.claim('claim','l',self.operator,self.secret)
        cid=claim()
        self.assertEqual(cid,claim())
        self.assertEqual(self.client.sent,2)
        self.client.mine()
        self.c.sync()
        self.client.blocks.popitem()
        claim()
        self.assertEqual(self.client.sent,3)
        self.client.mine()
        self.c.sync()
        self.assertEqual(self.c.settlement(lock)['status'],'claimed')
