"""隔离钱包投影，使用现有市场的临时测试账户、合成区块与真实签单流程。"""
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout, redirect_stderr
from pathlib import Path
from unittest.mock import patch

from xchain import Transaction, TxInput, TxOutput, address_script, p2pqh
from xchain.crypto import SigningCancelled
import test_market
from gateway import gateway
from wallet_summary import isolated_summary


class WalletSummaryTests(unittest.TestCase):
    def setUp(self):
        case = self.case = test_market.MarketTests()
        self.addCleanup(case.doCleanups)
        case.setUp()
        self.node, self.market = case.node, case.market
        self.buyer, self.seller = case.b, case.s
        self.wallet = self.market.wallets[self.buyer]

        # Replay 的批量方法默认只含池视图，补充 SDK 的两种查询。
        def outputs(points, *, include_mempool=True):
            return tuple(self.node.get_output(*p, include_mempool=include_mempool) for p in points)
        self.node.get_outputs = outputs

    def check(self, did, available, reserved=0):
        result = isolated_summary(self.market, did)
        self.assertEqual(address_script(result['address']), self.market.wallets[did].account.lock)
        self.assertEqual(result, dict(mode='isolated', height=len(self.node.blocks)-1,
                                      address=result['address'], did=did, available=str(available),
                                      reserved=str(reserved)))
        return result['address']

    def test_projection_is_read_only_and_excludes_credentials(self):
        before = self.node.sent
        with patch.object(self.wallet, 'fund', side_effect=AssertionError), \
                patch.object(self.wallet.signer, 'sign', side_effect=AssertionError):
            self.assertNotEqual(self.check(self.buyer, 0), self.check(self.seller, 0))
        self.assertEqual(before, self.node.sent)
        with self.assertRaises(ValueError):
            isolated_summary(self.market, 'unknown')
        self.wallet.signer = None
        with self.assertRaises(ValueError):
            isolated_summary(self.market, self.buyer)

    def test_unconfirmed_incoming_and_outgoing_spent_and_rollback(self):
        script = self.wallet.account.lock
        tx = Transaction([TxInput('02'*32, 1)], [
            TxOutput(12345, script), TxOutput(23456, script),
            TxOutput(50000, p2pqh(self.wallet.signer.pubkey))])
        self.node.broadcast(tx)
        self.check(self.buyer, 0)
        self.node.mine()
        self.check(self.buyer, 35801)
        self.check(self.seller, 0)
        self.node.broadcast(Transaction([TxInput(tx.txid, 0)], [TxOutput(11000, script)]))
        self.check(self.buyer, 23456)
        self.node.mine()
        self.check(self.buyer, 34456)
        self.node.blocks.popitem()
        self.check(self.buyer, 35801)

    def test_coinbase_maturity(self):
        reward = Transaction([TxInput('00'*32, 0xffffffff)], [TxOutput(500000, self.wallet.account.lock)])
        self.node.broadcast(reward)
        self.node.mine(99)
        self.check(self.buyer, 0)
        self.node.mine()
        self.check(self.buyer, 500000)

    def test_reserved_input_cancelled_then_released(self):
        c = self.case
        c.prepare()
        with patch.object(self.wallet.signer, 'sign', side_effect=SigningCancelled('cancelled')), \
                self.assertRaises(SigningCancelled):
            c.send(self.buyer, 'lock', **c.fields)
        self.check(self.buyer, 0, 1100000)
        trade = c.state()
        self.assertTrue(trade['fundingPending'])
        self.assertIn('termsTxId', trade)
        self.assertNotIn('lockTxId', trade)
        c.send(self.buyer, 'cancel')
        self.check(self.buyer, 1100000)
        self.assertNotIn('fundingPending', c.state())

    def test_lock_and_claim_only_credit_confirmed_recipient(self):
        c = self.case
        c.prepare()
        c.send(self.buyer, 'lock', **c.fields)
        self.check(self.buyer, 0)
        self.node.mine(6)
        self.check(self.buyer, 0)
        self.check(self.seller, 0)
        c.worker.tick()
        self.check(self.seller, 0)
        self.node.mine()
        self.check(self.seller, 1000000)
        self.check(self.buyer, 0)
        self.node.blocks.popitem()
        self.check(self.seller, 0)

    def test_refund_only_credits_confirmed_principal(self):
        c = self.case
        c.prepare()
        c.send(self.buyer, 'lock', **c.fields)
        self.node.mine(37)
        self.check(self.buyer, 0)
        c.send(self.buyer, 'refund')
        self.check(self.buyer, 0)
        self.node.mine()
        self.check(self.buyer, 1000000)
        self.check(self.seller, 0)

    def test_signed_listing_changes_do_not_fund_or_reserve(self):
        before = self.node.sent, len(self.node.blocks)
        listing = self.case.listing()
        with patch.object(self.market.wallets[self.seller], 'fund', side_effect=AssertionError):
            first = self.market.submit(self.seller, listing, {})
            self.assertEqual(first['status'], 'saved')
            self.check(self.seller, 0)
            edit = dict(listing, replaces=first['listingId'], title='修订版')
            second = self.market.submit(self.seller, edit, {})
            self.assertEqual(second['status'], 'saved')
            self.assertNotEqual(second['listingId'], first['listingId'])
            self.check(self.seller, 0)
            withdraw = dict(type='withdraw', seller=self.seller, listingId=second['listingId'])
            self.assertEqual(self.market.submit(self.seller, withdraw, {})['status'], 'withdrawn')
            self.check(self.seller, 0)
        self.assertEqual((self.node.sent, len(self.node.blocks)), before)

    def test_detached_publication_fee_stays_reserved(self):
        # 普通挂单已免费。用仍需上链的来源声明核对原 DATA 手续费预留。
        statement = dict(type='statement', author=self.seller,
                         fingerprint=self.case.buy['fingerprint'], text='本地样例')
        self.assertEqual(self.market.submit(self.seller, statement, {})['status'], 'pending')
        self.node.mine()
        self.check(self.seller, 0)
        self.node.blocks.popitem()
        self.check(self.seller, 0, 50000)

    def test_incomplete_output_and_moving_tip_fail_closed(self):
        self.wallet.fund(300000, 'lock')
        self.check(self.buyer, 300000)
        with patch.object(self.node, 'get_outputs', return_value=()), self.assertRaises(ValueError):
            isolated_summary(self.market, self.buyer)
        outputs = self.node.get_outputs
        def advance(points, **kwargs):
            if kwargs['include_mempool']:
                self.node.mine()
            return outputs(points, **kwargs)
        with patch.object(self.node, 'get_outputs', advance), self.assertRaisesRegex(ValueError, '链尖'):
            isolated_summary(self.market, self.buyer)

    def test_gateway_rejects_stale_identity_and_omits_external_balance(self):
        def run(sandbox, requests):
            stdin = io.StringIO(''.join(json.dumps(r)+'\n' for r in requests))
            output = io.StringIO()
            with tempfile.TemporaryDirectory() as tmp, patch('sys.stdin', stdin), \
                    redirect_stdout(output), redirect_stderr(io.StringIO()):
                gateway(self.market, Path(tmp)/'db', lambda _: self.buyer, sandbox)
            return [json.loads(line) for line in output.getvalue().splitlines()[1:]]
        replies = run(True, [dict(op='session', strictIdentity=True, testDid=d)
                             for d in ('unknown', '', self.buyer)] + [dict(op='wallet', did=self.buyer)])
        self.assertIn('error', replies[0])
        self.assertIn('error', replies[1])
        self.assertEqual(replies[2], dict(result=self.buyer))
        self.assertEqual(replies[3]['result']['did'], self.buyer)
        with patch.object(self.market.chain, 'sync', side_effect=AssertionError):
            self.assertEqual(run(None, [dict(op='wallet', did=self.buyer)]),
                             [dict(result=dict(mode='xctest2'))])


if __name__ == '__main__':
    unittest.main()
