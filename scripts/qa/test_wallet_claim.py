"""Synthetic team history, actual SDK payments and ASGI. No account, node or socket."""
from dataclasses import replace
from decimal import Decimal
import os
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_lite_bridge import Synthetic, bridge, packet
from claim_gateway import RecoveryWallet, gateway_app
import claim_gateway
import lite_wallet as api
from xchain import Key, Transaction, TxOutput, sha256
from xchain.protocol import Account, Coin, Payment

DOMAIN = 'recovery.example.org'
H, FEE = 2100, api.PROTOCOL_FEE


def account(key):
    return Account.public(key.pubkey, Key.generate().pubkey, Key.generate().pubkey)


def desc(a):
    return dict(keys=[k.hex() for k in a.keys], delay=a.delay)


class History(Synthetic):
    def __init__(self):
        self.tip = H+6
        self.secret = os.urandom(32)
        owner, claimant, refunder = (Key.generate() for _ in range(3))
        buyer, seller = account(owner), account(Key.generate())
        pay = Payment(H, sha256(claimant.pubkey), sha256(refunder.pubkey), buyer.lock,
                      sha256(self.secret), (TxOutput(100_000, seller.lock),), FEE)
        self.base = replace(self.tx(1), outputs=(TxOutput(pay.value+FEE, buyer.lock),))
        self.lock = pay.create(Coin.at(self.base), owner, FEE, account=buyer)
        self.claim = pay.claim(Coin.at(self.lock), claimant, self.secret)
        self.refund = pay.refund(Coin.at(self.lock), refunder)
        self.extra = {H:self.lock, H+6:self.claim}
        self.pool, self.events = {}, []
        payment = dict(block=H, claimant=pay.claimant.hex(), refundKey=pay.refund_key.hex(),
                       refundAccount=desc(buyer), sellerAccount=desc(seller), amount=pay.principal,
                       fee=FEE, secretHash=pay.secret_hash.hex(), wait=6, margin=36)
        params = dict(raw=self.refund.with_script(0, b'').serialize().hex(), payment=payment,
                      prevout=dict(amount=pay.value, script=pay.output.script.hex()))
        self.request = dict(action='signRefund', account=desc(buyer), publicKey=owner.pubkey.hex(),
                            refundPublicKey=refunder.pubkey.hex(), params=params)
        self.heights = {self.block(h):h for h in range(H+40)}

    def rules(self):
        return dict(super().rules(), next_height=self.tip+1, tip=self.block(self.tip))

    def get_blocks(self, heights):
        blocks = super().get_blocks(heights)
        for b in blocks:
            b['tip'] = self.block(self.tip)
            if b['height'] == 1:
                b['transactions'] = [self.base]
            if b['height'] in self.extra:
                b['transactions'].append(self.extra[b['height']])
        return blocks

    def _read_many(self, method, params, view):
        if method == 'getrawtransaction':
            return view, [self.pool[k].serialize().hex() for k, _ in params]
        return super()._read_many(method, params, view)

    def call(self, method, *args):
        if method == 'getrawmempool':
            return {k:dict(time=1) for k in self.pool}
        if method == 'gettxout' and args == (self.lock.txid, 0, True):
            out = self.lock.outputs[0]
            return dict(bestblock=self.block(self.tip), coinbase=False, confirmations=self.tip-H+1,
                        value=Decimal(out.amount)/10**8, scriptPubKey=dict(hex=out.script.hex()))
        if method == 'getrawtransaction' and args == (self.lock.txid, False, self.block(H)):
            return self.lock.serialize().hex()
        if method == 'sendrawtransaction' and args == (self.refund.serialize().hex(),):
            self.events.append('broadcast')
            return self.refund.txid
        return super().call(method, *args)

    def preflight(self, tx):
        self.events.append('preflight')
        return dict(allowed=tx == self.refund)


class ClaimTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        n = self.node = History()
        self.wallet = RecoveryWallet(n, n, api.Index(':memory:'))
        self.addCleanup(self.wallet.index.db.close)
        self.path = '/v1/claim/' + n.lock.txid
        self.app = gateway_app(self.wallet, DOMAIN)
        self.http = await self.client(self.app, 'https://' + DOMAIN)

    async def client(self, app, base):
        transport = httpx.ASGITransport(app=app, client=('127.0.0.1', 4178))
        return await self.enterAsyncContext(httpx.AsyncClient(
            transport=transport, base_url=base, trust_env=False,
            headers={'origin':api.ORIGIN, 'x-forwarded-proto':'https'}))

    async def assert_claim(self, code, height=H+6):
        n = self.node
        res = await self.http.get(self.path)
        self.assertEqual(res.status_code, code)
        self.assertEqual(res.headers['cache-control'], 'no-store')
        if code == 200:
            self.assertEqual(res.json(), dict(lockTxId=n.lock.txid, txid=n.claim.txid, height=height,
                                             confirmations=n.tip-height+1, secret=n.secret.hex()))
        else:
            self.assertNotIn(n.secret.hex(), res.text)

    async def test_pending_confirmed_rollback_and_reconfirmation(self):
        n = self.node
        n.tip = H-1
        await self.assert_claim(404)
        n.tip = H+5
        n.pool = {n.claim.txid:n.claim}
        await self.assert_claim(404)
        n.pool = {}
        n.tip = H+6
        await self.assert_claim(200)
        n.tip = H+12
        await self.assert_claim(200)
        n.tip = H+5
        await self.assert_claim(404)
        n.extra[H+36] = n.extra.pop(H+6)
        n.tip = H+36
        await self.assert_claim(200, H+36)

    async def test_refund_and_out_of_window_do_not_expose_material(self):
        n = self.node
        for offset, tx in [(5, n.claim), (37, n.claim), (37, n.refund)]:
            n.extra = {H:n.lock, H+offset:tx}
            n.tip = H
            await self.assert_claim(404)
            n.tip += offset
            await self.assert_claim(404)

    async def test_proof_rebuilt_against_original_lock(self):
        n = self.node
        raw = n.claim.inputs[0].script
        for pos in (0, 20, 3000, 3750, -1):
            bad = bytearray(raw)
            bad[pos] ^= 1
            self.assertIsNone(api._claim_secret(n.lock, H, n.claim.with_script(0, bytes(bad))))
        for fake in (replace(n.claim, expiry=H+35), replace(n.claim, outputs=n.claim.outputs[::-1]),
                     replace(n.claim, outputs=(n.claim.outputs[0], n.lock.outputs[1]))):
            self.assertIsNone(api._claim_secret(n.lock, H, fake))
        self.assertIsNone(api._claim_secret(n.lock, H+1, n.claim))

    async def test_wrong_checkpoint_tip_race_and_inconsistent_block(self):
        n = self.node
        await self.assert_claim(200)
        real = n.block
        with patch.object(n, 'block', lambda h: '0'*64 if h == 102 else real(h)):
            await self.assert_claim(503)
        rules = n.rules()
        with patch.object(n, 'rules', side_effect=[rules, dict(rules, tip='a'*64)]):
            await self.assert_claim(503)
        blocks = n.get_blocks((H, H+6))
        blocks[0]['block_hash'] = 'a'*64
        with patch.object(n, 'get_blocks', return_value=blocks):
            await self.assert_claim(503)

    async def test_origin_https_and_no_bridge_or_ordinary_send(self):
        c = self.http
        for header in ({'origin':'https://example.org'}, {'host':'other.example.org'},
                       {'x-forwarded-proto':'http'}):
            self.assertEqual((await c.get(self.path, headers=header)).status_code, 403)
        for bad in ('a', '0'*64, 'A'*64):
            self.assertEqual((await c.get('/v1/claim/'+bad)).status_code, 400)
        self.assertEqual((await c.get(self.path+'?x=1')).status_code, 403)
        self.assertEqual((await c.get('/v1/status')).json()['recovery'], 'xctest2/recovery/1')
        self.assertEqual(set((await c.get('/v1/tx/'+self.node.lock.txid)).json()),
                         {'txid', 'state', 'height', 'confirmations'})
        for path in ('/v1/broadcast', '/v1/protocol/check', '/v1/protocol/broadcast', self.path):
            self.assertEqual((await c.post(path, json={'action':'signLock'})).status_code, 403)
        local = await self.client(api.team_app(self.wallet), f'http://{api.HOST}:{api.PORT}')
        self.assertEqual((await local.get(self.path)).status_code, 200)
        self.assertEqual((await bridge.dispatch(local, packet(self.path)))['status'], 403)
        self.assertFalse(self.node.events)

    async def test_sdk_refund_checks_tip_and_preflights_once_before_send(self):
        n = self.node
        del n.extra[H+6]
        n.tip = H+35
        post = self.http.post
        path = '/v1/protocol/'
        early = await post(path+'check', json=n.request)
        self.assertEqual(early.json()['code'], 'EARLY')
        n.tip += 1
        self.assertEqual((await post(path+'check', json=n.request)).status_code, 200)
        req = dict(n.request, raw=n.refund.serialize().hex())
        self.assertEqual((await post(path+'broadcast', json=req)).json(), dict(txid=n.refund.txid))
        self.assertEqual((await post(path+'broadcast', json=req)).json()['code'], 'REPLAY')
        self.assertEqual(n.events, ['preflight','broadcast'])


class LauncherTests(unittest.TestCase):
    def test_gateway_separate_loopback_with_no_community_http_or_lab(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        cookie = root / '.cookie'
        cookie.touch(mode=0o600)
        shared = root / 'shared'
        shared.touch()
        shared.chmod(0o644)
        env = dict(WEB3AI_LITE_HOME=str(root), WALLET_HOST=DOMAIN, WALLET_NODE_PORT='42832',
                   WALLET_PEER_PORT='24680', WALLET_COOKIE=str(cookie), XCHAIN_OPENSSL_LIB=__file__)
        self.enterContext(patch.dict(os.environ, env, clear=True))
        self.addCleanup(os.umask, os.umask(0o077))
        self.enterContext(patch.object(claim_gateway.resource, 'setrlimit'))
        self.enterContext(patch.object(claim_gateway, 'prepare'))
        run = self.enterContext(patch.object(claim_gateway.uvicorn, 'run'))
        for bad in (dict(WEB3AI_PUBLIC_ORIGIN='https://example.org'), dict(WEB3AI_TEAM_ADAPTER='/')):
            with patch.dict(os.environ, bad), self.assertRaises(SystemExit):
                runpy.run_path(claim_gateway.__file__, run_name='__main__')
        for bad in (dict(WALLET_ISOLATED='1'), dict(WALLET_COOKIE=str(shared))):
            with patch.dict(os.environ, bad), self.assertRaises(SystemExit):
                claim_gateway.main()
        with patch.dict(os.environ, WALLET_HOST='127.0.0.1:24972'), self.assertRaises(ValueError):
            claim_gateway.main()
        claim_gateway.main()
        run.assert_called_once()
        kw = run.call_args.kwargs
        self.assertEqual((kw['host'], kw['port']), ('127.0.0.1', 24973))
        self.assertFalse(kw['access_log'] or kw['proxy_headers'])


if __name__ == '__main__':
    unittest.main()
