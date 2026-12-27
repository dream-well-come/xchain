"""Deterministic local-index regressions. These are not signed transactions."""
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase, mock

from test_index_plus import a, b, c, d, change, money, register, Coin
from test_local import Source
from xchain.protocol import _undo, local
from xchain.protocol.inspect import inspect
from xchain.protocol.local import LocalIndex, IndexErrorLocal, GENESIS


class Incremental(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name)/'index.db'
        self.store = LocalIndex(self.path, create=True)
        self.addCleanup(self.store.close)
        self.source = Source()
        self.fa, self.fb = money(11, a), money(12, b)
        self.ra, self.rb = register(a, self.fa), register(b, self.fb)
        self.source.add(self.fa, self.fb)
        self.source.add(self.ra)
        self.source.add(self.rb)
        self.move = change(self.ra.txid, self.ra, self.fa, Coin.at(self.fa,2), a, c)
        self.source.add(self.move)
        self.terms = dict(accounts=[a,b,c,d])

    def check_full(self):
        result = inspect(self.store,'status',client=self.source,verify=True,terms=self.terms)
        self.assertTrue(result['replay_matched'])
        self.assertEqual(result['missing_records'],0)

    def start(self):
        self.store.register_descriptors(**self.terms)
        self.store.sync(self.source)
        self.check_full()

    def test_only_earliest_affected_suffix_and_siblings(self):
        self.store.register_descriptors(accounts=(a,))
        self.store.sync(self.source)
        original = local._View.read_block
        reads = []

        def traced(view, height, block):
            reads.append(height)
            return original(view, height, block)

        with mock.patch.object(local._View,'read_block',traced):
            self.assertEqual(self.store.register_descriptors(accounts=(d,)),1)
            self.assertFalse(reads)
            self.assertEqual(self.store.register_descriptors(accounts=(c,b)),2)
            self.assertEqual(reads,[3,4])
            self.assertEqual(self.store.register_descriptors(accounts=(c,b)),0)
            self.assertEqual(reads,[3,4])
        self.check_full()

    def test_detach_does_not_parse_prefix(self):
        self.start()
        self.source.rows = self.source.rows[:2]
        self.source.loads.clear()
        with mock.patch.object(local._View,'read_block',side_effect=AssertionError('prefix replay')):
            self.assertEqual(self.store.sync(self.source)['detached'],2)
        self.assertFalse(self.source.loads)
        self.check_full()

    def test_restore_all_overwritten_rows_and_order(self):
        self.start()
        self.source.rows.pop()
        self.store.sync(self.source)
        with self.store.snapshot() as view:
            self.assertEqual(view.identity_status(self.ra.txid)['credential'],(self.ra.txid,0))
            self.assertEqual(view.output_evidence(self.fa.txid,1)['status'],'unspent')
            self.assertEqual(view.lock_status(c)['status'],'unused')
        self.check_full()
        self.source.add(self.move,branch=1)
        self.store.sync(self.source)
        self.check_full()
        self.source.rows = []
        self.assertEqual(self.store.sync(self.source)['detached'],4)
        with self.store.snapshot() as v:
            self.assertEqual(v.tip,(0,GENESIS))
            self.assertFalse(v.identities)
            self.assertEqual(len(v._accounts),4)

    def test_late_descriptor_retained_across_deeper_fork(self):
        self.store.sync(self.source)
        self.store.register_descriptors(**self.terms)
        self.source.rows = self.source.rows[:1]
        self.source.add(self.rb,self.ra,branch=1)
        self.store.sync(self.source)
        self.assertEqual(self.store.register_descriptors(**self.terms),0)
        self.check_full()

    def test_corrupt_earlier_frame_falls_back_after_partial_undo(self):
        self.start()
        self.store.db.execute("UPDATE undo SET digest=zeroblob(32) WHERE h=3")
        self.source.rows = self.source.rows[:2]
        self.assertEqual(self.store.sync(self.source)['detached'],2)
        self.assertEqual(self.store.db.execute('SELECT count(*) FROM undo').fetchone()[0],2)
        self.check_full()

    def test_missing_frame_on_late_descriptor_rebuilds(self):
        self.store.register_descriptors(accounts=[a,b])
        self.store.sync(self.source)
        self.store.db.execute("DELETE FROM undo WHERE h=4")
        self.store.register_descriptors(accounts=[c,d])
        self.check_full()
        self.assertEqual(self.store.db.execute("SELECT count(*) FROM undo").fetchone()[0],4)

    def test_damaged_source_rolls_back_entire_repair(self):
        self.store.register_descriptors(accounts=[a,b])
        self.store.sync(self.source)
        self.store.db.execute("UPDATE blocks SET body='[]' WHERE h=4")
        with self.assertRaises(IndexErrorLocal):
            self.store.register_descriptors(accounts=[c])
        with self.store.snapshot() as view:
            self.assertEqual(view.tip[0],4)
            self.assertTrue(view.missing)
            self.assertEqual(len(view._accounts),2)
        self.assertEqual(self.store.db.execute('SELECT count(*) FROM undo').fetchone()[0],4)

    def test_partial_detach_exception_is_atomic(self):
        self.start()
        self.source.rows = self.source.rows[:2]
        step = _undo._step

        def abort(db,h,*rest):
            step(db,h,*rest)
            if h==3:
                raise RuntimeError('simulated interruption')
        with mock.patch.object(_undo,'_step',abort):
            with self.assertRaises(RuntimeError):
                self.store.sync(self.source)
        with self.store.snapshot() as view:
            self.assertEqual(view.tip[0],4)
        self.assertEqual(self.store.sync(self.source)['detached'],2)
        self.check_full()

    def test_read_snapshot_during_rewind(self):
        self.start()
        with LocalIndex(self.path,readonly=True) as reader:
            with reader.snapshot() as old:
                self.source.rows.pop()
                self.store.sync(self.source)
                self.assertEqual(old.tip[0],4)
                self.assertEqual(old.lock_status(c)['first'],self.ra.txid)
            with reader.snapshot() as now:
                self.assertEqual(now.tip[0],3)
                self.assertIsNone(now.lock_status(c)['first'])
        self.check_full()

    def test_offline_rebuild_restores_frames(self):
        self.start()
        self.store.db.execute('DELETE FROM undo')
        self.assertEqual(self.store.rebuild()[0],4)
        self.assertEqual(self.store.db.execute('SELECT count(*) FROM undo').fetchone()[0],4)
        self.check_full()

    def test_disabled_change_tracking_stops_writes(self):
        self.store.db.execute('PRAGMA recursive_triggers=OFF')
        with self.assertRaises(IndexErrorLocal):
            self.store.sync(self.source)
        with self.store.snapshot() as view:
            self.assertEqual(view.tip,(0,GENESIS))
