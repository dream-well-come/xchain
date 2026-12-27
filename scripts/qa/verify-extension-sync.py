"""Offline, synthetic blocks and in-memory SQLite. No account, RPC or SSH."""
from contextlib import redirect_stdout
import io
from pathlib import Path
import sys
from threading import Lock
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/"team"))
from extension_api import BATCH, CHECKPOINT, GENESIS, TEAM, Index, warm_once


class Chain:
    top = 2074
    broken = None
    disconnected = None
    changed = None
    fork = None

    def digest(self, h):
        if h in (0, 102, 2073):
            return {0: GENESIS, 102: CHECKPOINT, 2073: TEAM}[h]
        return f'{h + (10000 if self.fork and h >= self.fork else 0):064x}'

    def call(self, method, *args):
        if method == 'getblockhash':
            return self.digest(args[0])
        if method == 'getrawmempool':
            return {} if args else []
        raise AssertionError('Unexpected RPC')

    def rules(self):
        return dict(tip=self.digest(self.top))

    def get_blocks(self, heights):
        self.read.append(heights[0])
        self.meta = {}
        rows = []
        for h in heights:
            digest = self.digest(h)
            tx = SimpleNamespace(txid=digest, outputs=())
            parent = self.digest(h-1)
            rows.append(dict(height=h, block_hash=digest, previous_hash=parent,
                             network='xctest2', genesis=GENESIS, tip=self.digest(self.top), transactions=[tx]))
            self.meta[digest] = dict(height=h,hash=digest,previousblockhash=parent,
                                     nTx=1, tx=[digest],time=h,confirmations=self.top-h+1)
            if h == self.broken:
                self.meta[digest]['tx'] = ['0'*64]
            if h == self.disconnected:
                rows[-1]['previous_hash'] = '0'*64
            if h == self.changed:
                self.top += 1
        return rows

    def _read_many(self, method, requests, expected):
        if method != 'getblock':
            raise AssertionError('Unexpected RPC')
        return ('xctest2',GENESIS,self.digest(self.top),self.top+1), [self.meta[d] for d, _ in requests]


class SyncTests(unittest.TestCase):
    def setUp(self):
        self.index = Index(':memory:')
        self.addCleanup(self.index.db.close)
        self.chain = Chain()
        self.chain.read = []
        self.wallet = SimpleNamespace(reader=self.chain, client=self.chain, index=self.index, lock=Lock(),
          status=lambda:dict(height=self.chain.top, tip=self.chain.digest(self.chain.top)))
        self.output = redirect_stdout(io.StringIO())
        self.output.__enter__()
        self.addCleanup(self.output.__exit__, None, None, None)

    def test_bad_transaction_rolls_back_entire_batch(self):
        self.chain.broken = BATCH+9
        with self.assertRaises(RuntimeError):
            warm_once(self.wallet)
        self.assertIsNone(self.index.block(BATCH+1))
        self.assertEqual(self.index.q('SELECT count(*) FROM txs').fetchone()[0], BATCH)

    def test_wrong_parent_never_advances_scan(self):
        self.chain.disconnected = BATCH-1
        with self.assertRaises(RuntimeError):
            warm_once(self.wallet)
        self.assertIsNone(self.index.block(1))

    def test_tip_race_resumes_after_committed_prefix(self):
        self.chain.changed = 2*BATCH+20
        with self.assertRaises(RuntimeError):
            warm_once(self.wallet)
        self.assertIsNotNone(self.index.block(2*BATCH))
        self.assertIsNone(self.index.block(2*BATCH+1))
        self.chain.read.clear()
        self.chain.changed = None
        self.assertEqual(warm_once(self.wallet),2075)
        self.assertEqual(self.chain.read[0],2*BATCH+1)
        self.assertEqual(self.index.block(2075),self.chain.digest(2075))

    def test_fork_rolls_back_only_stale_suffix(self):
        self.assertEqual(warm_once(self.wallet),2074)
        self.chain.read.clear()
        self.chain.fork = 2074
        self.chain.top = 2076
        self.assertEqual(warm_once(self.wallet),2076)
        self.assertEqual(self.chain.read,[2074])
        self.assertEqual(self.index.block(2073),TEAM)
        self.assertEqual(self.index.block(2074),self.chain.digest(2074))
        self.assertEqual(self.index.lookup(f'{2074:064x}',2076)['state'],'detached')
        self.chain.read.clear()
        self.assertEqual(warm_once(self.wallet),2076)
        self.assertEqual(self.chain.read,[])


if __name__ == '__main__':
    unittest.main(verbosity=2)
