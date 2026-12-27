"""RC2 Python order controls for the JS budget matrix, using only synthetic blocks.

Run from the integrated root with
    .runtime/python/bin/python -B scripts/qa/test_budget_control.py -v

The board stores demands in JS. This suite enters at Market.submit with the
downstream order context and does not claim to test or remove a saved demand.
"""
import os
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
lib = ROOT / '.runtime/lib/libcrypto.3.dylib'
if lib.is_file():
    os.environ.setdefault('XCHAIN_OPENSSL_LIB', str(lib))
sys.path.insert(0, str(ROOT / 'market/community/rc2'))

import test_market
from terms import MarketError
from xchain import COIN
from xchain.protocol import Record
from xchain.transaction import MAX_MONEY

CAP = 2_100_000_000_000_000
MAX_PRICE = CAP - 100_000  # lock and settlement fees, 50,000 each


class BudgetControl(unittest.TestCase):
    def setUp(self):
        self.f = f = test_market.MarketTests()
        self.addCleanup(f.doCleanups)
        f.setUp()
        f.send(f.b, 'cancel')  # Fixture has an existing 1M order. Keep it as a sentinel.
        self.wallet = f.market.wallets[f.b]
        self.assertEqual(MAX_MONEY, CAP)
        self.assertEqual(f.market.policy.quote()['maximum'], str(MAX_PRICE))

    def isolated_policy(self):
        f = self.f
        f.market.policy = replace(f.market.policy, maximum=49 * COIN)
        self.assertEqual(f.market.policy.quote()['maximum'], '4900000000')

    def publish(self, price):
        f = self.f
        record = f.listing(price=str(price))
        receipt = f.market.submit(f.s, record, {})
        self.assertEqual(receipt['status'], 'saved')
        f.buy = dict(f.buy, amount=str(price), listingId=receipt['listingId'],
                     fingerprint=record['fingerprint'])

    def ledger(self):
        f = self.f
        return (f.node.sent, len(f.node.blocks), tuple(f.node.pool),
                tuple(map(tuple, f.c.db.execute('SELECT ref,id FROM rc_sent ORDER BY ref'))),
                tuple(map(tuple, f.c.db.execute('SELECT id,txid,vout FROM order_funding ORDER BY id'))))

    def orders(self):
        return tuple(map(tuple, self.f.c.db.execute(
            'SELECT id,body,cancelled,opened FROM orders ORDER BY rowid')))

    @contextmanager
    def rejected_without_effect(self, reason):
        f = self.f
        before = self.ledger(), self.orders()
        seller = f.market.wallets[f.s]
        with patch.object(self.wallet, 'fund', wraps=self.wallet.fund) as buy_fund, \
             patch.object(seller, 'fund', wraps=seller.fund) as sell_fund, \
             patch.object(f.c, 'lock', wraps=f.c.lock) as lock:
            with self.assertRaisesRegex(MarketError, reason):
                yield
            buy_fund.assert_not_called()
            sell_fund.assert_not_called()
            lock.assert_not_called()
        self.assertEqual((self.ledger(), self.orders()), before)

    def place(self, **context):
        f = self.f
        before, count = self.ledger(), len(self.orders())
        result = f.market.submit(f.b, f.buy, context)
        self.assertEqual(result['status'], 'ordered')
        f.id = result['orderId']
        self.assertEqual(len(self.orders()), count + 1)
        self.assertEqual(self.ledger(), before)  # No payment at order creation.
        t = f.state()
        self.assertEqual((t['id'], t['amount'], t['maxTotal']),
                         (f.id, f.buy['amount'], context.get('maxTotal')))
        f.prepare()

    def lock(self, expected_total):
        f = self.f
        note = Record.data_hash(bytes.fromhex(f.state()['termsHash']))
        with patch.object(self.wallet, 'fund', wraps=self.wallet.fund) as fund:
            result = f.send(f.b, 'lock', **f.fields)
            self.assertEqual(result['status'], 'pending')
            fund.assert_called_once()
            self.assertEqual(fund.call_args.args[:2], (expected_total - self.wallet.funding_fee, 'lock'))
            self.assertEqual(fund.call_args.args[2].script, note.script)
        f.node.mine()
        t = f.state()
        self.assertEqual(t['status'], 'locked')
        source = f.c.funding(f.id).prevout
        payment = f.c.tx(result['txId'])
        self.assertEqual(source.amount + int(t['fundingFee']), expected_total)
        self.assertEqual(payment.fee([source]), 50_000)
        self.assertEqual(payment.outputs[0].amount, int(t['amount']) + 50_000)

    def test_demand_max_total_cap_plus_one_refused_before_order(self):
        self.isolated_policy()
        with self.rejected_without_effect('超出含费上限或预算无效'):
            self.place(demandId='qa', maxTotal=str(CAP + 1))

    def test_demand_max_total_exact_cap_permits_normal_order_and_lock(self):
        self.isolated_policy()
        self.place(demandId='qa', maxTotal=str(CAP))
        self.lock(1_100_000)

    def test_generic_max_price_plus_one_funding_fee_refused_before_order(self):
        self.publish(MAX_PRICE)
        self.wallet.funding_fee = 1
        with self.rejected_without_effect('含费总额超出可结算范围'):
            self.place()

    def test_generic_max_price_zero_funding_fee_permits_exact_cap_lock(self):
        self.publish(MAX_PRICE)
        self.place()
        self.lock(CAP)

    def test_generic_max_price_minus_one_plus_one_funding_fee_permits_lock(self):
        self.publish(MAX_PRICE - 1)
        self.wallet.funding_fee = 1
        self.place()
        self.lock(CAP)

    def test_fee_increase_after_verification_preserves_existing_unpaid_order(self):
        self.publish(MAX_PRICE)
        self.place()
        f = self.f
        self.wallet.funding_fee = 1
        with self.rejected_without_effect('含费总额超出可结算范围'):
            f.send(f.b, 'lock', **f.fields)
        self.assertEqual(f.state()['status'], 'ordered')
        self.assertIsNone(f.c.status(f.id))

    def test_isolated_policy_cannot_publish_generic_max_price(self):
        self.isolated_policy()
        with self.rejected_without_effect('金额超出可结算范围'):
            self.publish(MAX_PRICE)


if __name__ == '__main__':
    unittest.main()
