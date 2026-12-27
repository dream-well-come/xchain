"""Local SQLite integration with *synthetic* confirmed blocks and temporary stores."""
from pathlib import Path
import subprocess
import sys
import tempfile
from unittest import TestCase, mock

from test_index_plus import a, b, c, d, money, register, change, ident, vm
from xchain import NetworkError, TxOutput, Transaction
from xchain.protocol import Coin, Record
from xchain.protocol.local import LocalIndex, GENESIS, IndexErrorLocal
from xchain.protocol.inspect import inspect, descriptors


class Source:
    network, genesis, online = "xctest2", GENESIS, False

    def __init__(self):
        self.rows = []
        self.loads = []

    def add(self, *txs, branch=0):
        h = len(self.rows)+1
        self.rows.append(dict(height=h, block_hash=ident(branch*10000+h), transactions=txs,
                              previous_hash=self.call("getblockhash", h-1),
                              network=self.network, genesis=self.genesis))

    def call(self, name, *args):
        if name == "getnetworkinfo":
            return dict(networkactive=self.online, connections=int(self.online))
        if name == "getblockhash":
            return self.rows[args[0]-1]["block_hash"] if args[0] else self.genesis
        raise AssertionError(name)

    def rules(self):
        return dict(next_height=len(self.rows)+1, tip=self.call("getblockhash",len(self.rows)),
                    network=self.network,genesis=self.genesis)

    def get_blocks(self, heights):
        self.loads.extend(heights)
        return [dict(self.rows[h-1], tip=self.rules()["tip"]) for h in heights]


class Durable(TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name)/"local.sqlite"
        self.ix = LocalIndex(self.path, create=True)
        self.addCleanup(self.ix.close)
        self.s = Source()
        self.fa, self.fb = money(1, a), money(2, b)
        self.ra, self.rb = register(a, self.fa), register(b, self.fb)
        self.s.add(self.fa, self.fb)
        self.s.add(self.ra, self.rb)
        self.terms = dict(accounts=(a,b,c,d))

    def check_all(self):
        report=inspect(self.ix, "status", client=self.s, verify=True, terms=self.terms)
        self.assertTrue(report["replay_matched"])
        self.assertEqual(report["missing_records"],0)

    def start(self):
        self.ix.register_descriptors(**self.terms)
        self.ix.sync(self.s,batch=1)

    def test_restart_late_terms(self):
        self.assertGreater(self.ix.sync(self.s)["missing"],0)
        self.assertEqual(self.ix.register_descriptors(**self.terms),4)
        self.assertEqual(self.ix.register_descriptors(**self.terms),0)
        self.check_all()
        self.s.loads.clear()
        with LocalIndex(self.path) as other:
            self.assertEqual(other.sync(self.s)["downloaded"],0)
            self.assertEqual(self.s.loads,[])
            self.s.add(money(4,c))
            self.assertEqual(next(other.follow(self.s))["downloaded"],1)
            self.assertEqual(self.s.loads,[3])
        self.check_all()

    def test_conflict_and_rewind(self):
        self.start()
        sa=change(self.ra.txid,self.ra,self.fa,Coin.at(self.fa,2),a,c,vm.START,3)
        rb=change(self.rb.txid,self.rb,self.fb,Coin.at(self.fb,2),b,c)
        self.s.add(sa, rb)
        self.ix.sync(self.s)
        with self.ix.snapshot() as view:
            self.assertEqual(view.lock_status(c)["waiting"],self.ra.txid)
            self.assertEqual(view.identity_status(self.rb.txid)["conflict_role"],"later")
        self.s.rows.pop()
        self.s.add(rb,sa,branch=1)
        self.assertEqual(self.ix.sync(self.s)["detached"],1)
        with self.ix.snapshot() as view:
            self.assertEqual(view.lock_status(c)["first"],self.rb.txid)
            self.assertEqual(view.identity_status(self.ra.txid)["warning"],"occupied")
        self.check_all()

    def test_cancel_never_awards_ineligible_claimant(self):
        self.start()
        sa=change(self.ra.txid,self.ra,self.fa,Coin.at(self.fa,2),a,c,vm.START,3)
        rb=change(self.rb.txid,self.rb,self.fb,Coin.at(self.fb,2),b,c)
        self.s.add(sa,rb)
        self.s.add(change(self.ra.txid,sa,sa,Coin.at(self.fa,3),a,c,vm.CANCEL,3))
        self.ix.sync(self.s)
        with self.ix.snapshot() as v:
            info=v.lock_status(c)
            self.assertIsNone(info["waiting"])
            self.assertIsNone(info["first"])
            self.assertEqual(info["later"],[self.rb.txid])
            self.assertEqual(v.identity_status(self.ra.txid)["status"],"active")
            self.assertEqual(v.check_identity(None,c,"register")["reason"],"disputed")
        self.check_all()

    def test_same_block_parent_and_unknown(self):
        self.s.rows.clear()
        self.s.add(self.ra,self.fa)
        self.start()
        self.assertEqual(inspect(self.ix,"output",self.fa.txid)["result"]["status"],"spent")
        self.assertEqual(inspect(self.ix,"output",ident(51))["result"]["status"],"unknown")
        self.assertEqual(inspect(self.ix,"grant",ident(51))["result"]["status"],"unknown")
        self.check_all()

    def test_no_replacement_no_automatic_migration(self):
        with self.assertRaises(FileExistsError):
            LocalIndex(self.path,create=True)
        self.ix.db.execute("UPDATE config SET format='old'")
        with self.assertRaises(IndexErrorLocal):
            LocalIndex(self.path)
        with self.assertRaises(ValueError):
            descriptors({"wallet":[]})

    def test_cannot_sync_wrong_chain_or_external_peer(self):
        self.s.online=True
        with self.assertRaises(NetworkError):
            self.ix.sync(self.s)
        self.s.online=False
        self.s.genesis=ident(123)
        with self.assertRaises(NetworkError):
            self.ix.sync(self.s)
        self.assertEqual(inspect(self.ix,"status")["height"],0)

    def test_atomic_page_and_interrupted_writer(self):
        self.start()
        self.s.add(money(10,c))
        self.s.add(money(10,c))
        with self.assertRaises(ValueError):
            self.ix.sync(self.s)
        self.assertEqual(inspect(self.ix,"status")["height"],2)
        self.s.rows.pop()
        script = """import os,sys
from xchain.protocol.local import LocalIndex
with LocalIndex(sys.argv[1]) as db:
    with db._atomic(True):
        db.db.execute('UPDATE config SET height=999')
        db.db.execute("DELETE FROM state WHERE n='identities'")
        os._exit(27)
"""
        result=subprocess.run([sys.executable,"-B","-c",script,str(self.path)],check=False)
        self.assertEqual(result.returncode,27)
        self.assertEqual(inspect(self.ix,"status")["result"]["identities"],2)
        self.assertEqual(self.ix.sync(self.s)["downloaded"],1)
        self.check_all()

    def test_read_snapshot_and_follow(self):
        self.start()
        with LocalIndex(self.path,readonly=True) as reader,reader.snapshot() as v:
            self.s.add(money(9,d))
            with self.assertRaises(NetworkError):
                inspect(self.ix,"status",client=self.s)
            self.ix.sync(self.s)
            self.assertEqual(v.tip[0],2)
            self.assertNotIn(ident(3),v._hashes)
        self.check_all()

    def test_missing_batch_and_blind_spot(self):
        self.start()
        self.s.add(money(4,c))
        with mock.patch.object(self.s,'get_blocks',return_value=[]):
            with self.assertRaises(NetworkError):
                self.ix.sync(self.s)
        self.assertEqual(inspect(self.ix,"status")["height"],2)
        self.ix.sync(self.s)
        self.ix.db.execute("DELETE FROM state WHERE n='identities'")
        with self.assertRaises(IndexErrorLocal):
            self.check_all()

    def test_broken_journal_refuses_replay_and_new_db_recovers(self):
        self.start()
        self.ix.db.execute("UPDATE blocks SET body='[]' WHERE h=1")
        with self.assertRaises(IndexErrorLocal):
            self.check_all()
        with LocalIndex(self.path.with_name("second.db"),create=True) as fresh:
            fresh.register_descriptors(**self.terms)
            fresh.sync(self.s)
            self.assertTrue(inspect(fresh,'status',client=self.s,verify=True,
                                    terms=self.terms)['replay_matched'])

    def test_follow_recovers_but_never_swaps_network(self):
        self.start()
        self.s.add(money(21,d))
        reader = self.ix.follow(self.s, interval=.1)
        original = self.s.get_blocks
        def changing(heights):
            data = original(heights)
            self.s.add(money(22,d))
            return data
        with mock.patch.object(self.s, "get_blocks", side_effect=changing):
            self.assertFalse(next(reader)["current"])
        self.assertEqual(inspect(self.ix,"status")["height"],2)
        with mock.patch.object(self.s,"get_blocks",side_effect=ConnectionError()):
            self.assertFalse(next(reader)["current"])
        self.assertEqual(next(reader)["downloaded"],2)
        self.s.online=True
        with self.assertRaises(NetworkError):
            next(reader)

    def test_temporary_cookie_absence_is_not_a_new_chain(self):
        self.start()
        reader = self.ix.follow(self.s, interval=.1)
        with mock.patch.object(self.s, "rules", side_effect=FileNotFoundError()):
            self.assertEqual(next(reader), {"status":"unavailable", "current":False})
        self.assertEqual(next(reader)["downloaded"], 0)
        with mock.patch.object(self.s,"rules",side_effect=PermissionError()):
            with self.assertRaises(PermissionError):
                next(reader)

    def test_data_and_link(self):
        self.start()
        rec=Record.data(b"public")
        pay=Transaction((Coin.at(self.ra).input(),Coin.at(self.fa,1).input()),
                        (self.ra.outputs[0], TxOutput(0,rec.script)))
        self.s.add(pay)
        self.ix.sync(self.s)
        result=inspect(self.ix,"record",pay.txid)["result"]
        self.assertTrue(result["accepted"])
        self.assertEqual(result["credential_source"],self.ra.txid)
        self.assertEqual(inspect(self.ix,"transaction",pay.txid)["result"]["fee"],500000)
        self.assertEqual(inspect(self.ix,"balance",a.identity_lock.hex())["result"]["amount"],100000)
        self.check_all()

