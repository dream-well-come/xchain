"""Synthetic blocks, temporary wallets and the real stdin gateway. No service or RPC."""
import io
import json
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import patch

from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from xchain import sha256

import test_plugin_trade as trades
from custody import seal
from gateway import gateway
from terms import canonical, commitment


def public():
    return ec.generate_private_key(ec.SECP256R1()).public_key().public_bytes(
        Encoding.X962, PublicFormat.UncompressedPoint).hex()


class CloudProofTests(unittest.TestCase):
    def setUp(self):
        self.q = q = trades.TeamBalanceTradeTests()
        self.addCleanup(q.doCleanups)
        q.setUp()
        self.buy = dict(q.sale, type='buy', listingId=q.lid, buyer=q.buyer, amount=q.listing['price'])
        self.device = dict(receiver=public(), draw=2**32-1)
        self.sender = public()
        self.secret = bytes(range(32))
        self.fields = dict(digest='12'*32, secretHash=sha256(self.secret).hex(),
                           factorHash='34'*32, packageHash='56'*32)

    def dispatch(self, **msg):
        q = self.q
        out = io.StringIO()
        with patch('sys.stdin', io.StringIO(json.dumps(msg)+'\n')), redirect_stdout(out), redirect_stderr(io.StringIO()):
            gateway(q.market, q.portal.team_home/'test-index', None, portal=q.portal)
        ready, response = map(json.loads, out.getvalue().splitlines())
        self.assertEqual(ready, dict(ready=True))
        return response

    def prepare(self, legacy=False):
        q = self.q
        if legacy:
            # Created before enabling the gateway policy, delivered after the switch.
            q.oid = q.execute(q.buyer, self.buy, 'buy')['orderId']
        else:
            msg = dict(op='submit', did=q.buyer, record=self.buy, context={})
            receipt = q.approve(q.buyer, self.dispatch(**msg)['prompt'], 'buy')
            q.oid = self.dispatch(**msg, approval=receipt)['result']['orderId']
        for actor in (q.seller,q.buyer):
            trade = self.dispatch(op='snapshot', did=actor, withBalance=False)['result']['trades'][0]
            self.assertEqual(trade.get('proofPolicy'), None if legacy else 'hkdf-zk-v1')
        self.assertIsNone(q.transfer(q.buyer, 'cloudRequest', **self.device)['cloud'])
        custody = q.transfer(q.seller, 'custodyKey')['custodyKey']
        self.envelope = seal(custody, q.oid, self.fields, self.secret)

    def publish(self, cipher, **extra):
        q = self.q
        cloud = dict(sender=self.sender, iv='78'*12, cipher=cipher, **extra)
        data = dict(action='seal', actor=q.seller, tradeId=q.oid, cloud=cloud,
                    envelope=self.envelope, **self.fields, **self.device)
        return dict(op='transfer', did=q.seller, data=data, walletOrderFunding=True)

    def check_limit(self, limit):
        q = self.q
        before = q.node.sent
        for bad in ('aa'*16,'a'*(limit-1),'aa'*(limit//2+1),'gg'*100):
            self.assertIn('密封包', self.dispatch(**self.publish(bad))['error'])
        self.assertIn('密封包', self.dispatch(**self.publish('aa'*17, url='https://example.org'))['error'])
        self.assertIsNone(q.transfer(q.buyer, 'cloudRequest', **self.device)['cloud'])
        msg = self.publish('ab'*(limit//2))
        receipt = q.approve(q.seller, self.dispatch(**msg)['prompt'], 'order')
        self.assertIn('请求不符', self.dispatch(**self.publish('cd'*(limit//2)), approval=receipt)['error'])
        prompt = self.dispatch(**msg)['prompt']
        receipt = q.approve(q.seller, prompt, 'order')
        self.assertTrue(self.dispatch(**msg, approval=receipt)['result']['verified'])
        self.assertIn('已使用', self.dispatch(**msg, approval=receipt)['error'])
        request = dict(op='transfer', did=q.buyer,
                       data=dict(actor=q.buyer, tradeId=q.oid, action='cloudRequest', **self.device))
        self.assertEqual(self.dispatch(**request)['result']['cloud'], msg['data']['cloud'])
        self.assertTrue(q.transfer(q.buyer, 'verify', **self.fields)['verified'])
        body, sig = q.chain.db.execute('SELECT body,signature FROM orders WHERE id=?',(q.oid,)).fetchone()
        order = json.loads(body)
        self.assertEqual(prompt['params']['digest'],commitment('order',order).hex())
        self.assertNotIn('cloud',order)
        self.assertLess(len(canonical(dict(order=order,signature=sig,envelope=self.envelope))),65536)
        self.assertEqual(q.node.sent,before)
        return order

    def test_proof_order_signature_and_cloud_cap(self):
        self.prepare()
        q = self.q
        order = self.check_limit(76000)
        self.assertEqual(order.pop('proofPolicy'),'hkdf-zk-v1')
        with q.chain.db:
            q.chain.db.execute('UPDATE orders SET body=? WHERE id=?',(canonical(order),q.oid))
        with self.assertRaisesRegex(ValueError,'签单'):
            q.transfer(q.buyer, 'verify', **self.fields)

    def test_old_order_keeps_old_limit_and_signature(self):
        self.prepare(legacy=True)
        self.assertNotIn('proofPolicy',self.check_limit(8192))

    def test_ordinary_funds_claim_with_proof_policy_and_no_cloud(self):
        q = self.q
        self.dispatch(op='snapshot',did=q.buyer,withBalance=False)
        q.protocol=False
        q.lock_order()
        self.assertEqual(q.market.snapshot(q.buyer)['trades'][0]['proofPolicy'],'hkdf-zk-v1')
        q.claim_and_review()


if __name__ == '__main__':
    unittest.main()
