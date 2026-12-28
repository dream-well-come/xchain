"""In-memory ASGI requests and a synthetic team history. No node or wallet credentials."""
import asyncio
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

TEAM_DIR = Path(__file__).resolve().parents[1] / 'team'
sys.path.insert(0, str(TEAM_DIR))
with patch.dict(os.environ, WEB3AI_TEAM_ADAPTER=str(TEAM_DIR)):
    import lite_bridge as bridge
from server.service import TEAM
from xchain import Transaction, TxInput, TxOutput, address, script_address, sha256
from xchain.protocol import Account
from xchain.team import CHECKPOINT, GENESIS

TID = 'a' * 64
ADDR = address(b'\x01' + b'd'*1312)
PUB, REFUND = (b'\x01' + bytes([n])*1312 for n in (1, 2))
ACC = Account((sha256(PUB), sha256(b'laptop'), sha256(b'card')))
SCRIPT = script_address(ACC.redeem)
COMBINED = ('/v1/wallet/' + ADDR + '?account=' + SCRIPT + '&daily=' + ACC.keys[0].hex()).replace(':', '%3A')
CONNECT = dict(action='connect', params={}, publicKey=PUB.hex(), refundPublicKey=REFUND.hex(),
               account=dict(keys=[k.hex() for k in ACC.keys], delay=ACC.delay))


def packet(path='/v1/status', body=None, method='GET'):
    return json.dumps(dict(method=method, path=path, body=body)).encode()+b'\n'


class Probe:
    isolated = False

    def __init__(self):
        self.submissions = []

    def view(self, **fields):
        return fields

    def protocol(self, data, operation):
        return dict(operation=operation, action=data['action'])

    def submit(self, raw, broadcast):
        self.submissions.append((raw, broadcast))
        if raw == 'lost':
            raise ConnectionError('private error')
        return dict(txid=TID)


class Synthetic:
    """Implement only the reads used by actual Wallet.prepare, combined and DID views."""
    def __init__(self):
        self.heights = {self.block(h): h for h in range(2074)}

    def close(self):
        pass

    def block(self, h):
        return {0:GENESIS, 102:CHECKPOINT, 2073:TEAM}.get(h, f'{h:064x}')

    def rules(self):
        return dict(network='xctest2', genesis=GENESIS, next_height=2074, tip=TEAM)

    def call(self, method, *args):
        if method == 'getblockhash':
            return self.block(args[0])
        if method == 'getrawmempool':
            return {}
        if method == 'getmempoolinfo':
            return dict(mempoolminfee=0)
        raise AssertionError(method)

    def tx(self, h):
        return Transaction([TxInput('00'*32, 0xffffffff, script=h.to_bytes(4, 'big'))],
                           [TxOutput(100, b'\x51')])

    def get_blocks(self, heights):
        return [dict(network='xctest2', genesis=GENESIS, tip=TEAM, height=h, block_hash=self.block(h),
                     previous_hash=self.block(h-1), transactions=[self.tx(h)]) for h in heights]

    def _read_many(self, method, params, view):
        if not params:
            return view, []
        if method != 'getblock':
            raise AssertionError(method)
        return view, [dict(hash=b, height=h, previousblockhash=self.block(h-1), time=h,
                           confirmations=2074-h, nTx=1, tx=[self.tx(h).txid])
                      for b,_ in params for h in [self.heights[b]]]


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.env = dict(WEB3AI_LITE_HOME=str(self.home), WEB3AI_PLUGIN='team', PORT='4178')
        self.enterContext(patch.dict(os.environ, self.env, clear=True))
        self.probe = Probe()

    def run_lines(self, *lines):
        stream = io.BytesIO()
        asyncio.run(bridge.serve(bridge.team_app(self.probe), io.BytesIO(b''.join(lines)), stream))
        header, *answers = map(json.loads, stream.getvalue().splitlines())
        self.assertEqual(header, {'ready': True})
        return answers

    def test_stdio_real_app_warm_and_query_without_listener(self):
        old = self.home/'lite-team-wallet.sqlite3'
        old.write_bytes(b'untouched')
        script = """
import sys, runpy, socket
def offline(*args, **kwargs):
    raise AssertionError('no network')
socket.socket.connect = socket.socket.bind = offline
sys.path.insert(0, sys.argv.pop())
import test_lite_bridge as t, lite_wallet
lite_wallet.Remote = t.Synthetic
runpy.run_path(str(t.TEAM_DIR/'lite_bridge.py'), run_name='__main__')
"""
        payload = (packet() + packet('/v1/tx/'+Synthetic().tx(2073).txid) + packet(COMBINED) +
                   packet('/v1/protocol/check', json.dumps(CONNECT), 'POST') +
                   packet('/v1/broadcast', '{"raw":"00"}', 'POST'))
        p = subprocess.run([sys.executable,'-IBu','-c',script,'--progress',str(Path(__file__).resolve().parent)],
                           env=self.env, input=payload, capture_output=True, timeout=30, check=True)
        *progress,ready,status,tx,wallet,identity,bad = map(json.loads, p.stdout.splitlines())
        self.assertEqual(progress, [dict(height=h, target=2073) for h in [*range(0,2073,128),2073]])
        self.assertEqual(p.stderr, b'')
        self.assertEqual(ready, {'ready':True})
        self.assertEqual(status['body']['teamAnchor'], TEAM)
        self.assertEqual(tx['body']['height'], 2073)
        self.assertEqual(wallet['body']['account'], SCRIPT)
        self.assertEqual(wallet['body']['available'], 0)
        self.assertEqual(identity['body']['status'], 'unregistered')
        self.assertEqual(bad['status'], 400)
        self.assertEqual(old.read_bytes(), b'untouched')
        self.assertFalse(bridge.index_path().stat().st_mode & 0o077)

    def test_routes_query_and_original_body(self):
        results = self.run_lines(packet('/v1/wallet/'+ADDR), packet(COMBINED), packet('/v1/tx/'+TID),
            packet('/v1/protocol/check', '{"action":"connect"}', 'POST'),
            packet('/v1/preflight', '{"raw":"aa"}', 'POST'), packet('/v1/broadcast', '{"raw":"bb"}', 'POST'))
        self.assertEqual([r['status'] for r in results], [200]*6)
        self.assertEqual(results[0]['body'], dict(address=ADDR))
        self.assertEqual(results[1]['body'], dict(address=ADDR, account=SCRIPT, daily=ACC.keys[0].hex()))
        self.assertEqual(results[2]['body'], dict(tid=TID))
        self.assertEqual(results[3]['body'], dict(action='connect', operation='check'))
        self.assertEqual(self.probe.submissions, [('aa',False), ('bb',True)])

    def test_no_proxy_protocol_write_or_query_smuggling(self):
        paths = ['http://localhost/v1/status', '//external/', '/rpc', '/docs', '/v1/status?',
                 '/v1/status?x=1', '/v1/tx/'+TID[:-1], '/v1/tx/'+TID+'#x', '/v1/wallet/../status',
                 COMBINED.replace('%3A','%253A'), COMBINED+'&account='+SCRIPT, COMBINED+'&x=1',
                 '/v1/wallet/'+ADDR+'?daily='+TID, '/v1/protocol/check', '/v1/broadcast']
        invalid = [packet(p) for p in paths] + [packet(p, '{}', 'POST') for p in (
            '/v1/protocol/broadcast','/v1/protocol/preflight','/v1/status','/v1/broadcast?x=1','/v1/broadcast/')]
        invalid.extend([packet(body='{}'), packet(method='HEAD'), packet('/v1/broadcast', {}, 'POST')])
        self.assertEqual([r['status'] for r in self.run_lines(*invalid)], [403]*len(invalid))
        self.assertFalse(self.probe.submissions)

    def test_invalid_json_duplicate_fields_size_and_truncation(self):
        request = packet('/v1/broadcast', '{"raw":"00"}', 'POST')
        results = self.run_lines(b'\xff\n', b'null\n', b'{' + b'"body":null,' + request[1:],
            packet('/v1/broadcast', '{"raw":"00","raw":"11"}', 'POST'),
            packet('/v1/protocol/check', '{"action":"a","action":"b"}', 'POST'),
            packet('/v1/broadcast', 'x'*(bridge.MAX_BODY+1), 'POST'),
            b'x'*(bridge.MAX_LINE+1) + request, packet(), request.rstrip())
        self.assertEqual([r['status'] for r in results], [400]*5 + [413,413,200])
        self.assertFalse(self.probe.submissions)

    def test_throttle_and_no_automatic_resend(self):
        lost = packet('/v1/broadcast', '{"raw":"lost"}', 'POST')
        responses = self.run_lines(lost, *[packet('/v1/preflight', '{"raw":"00"}', 'POST')]*8)
        self.assertEqual(responses[0]['status'], 503)
        self.assertNotIn('private error', str(responses))
        self.assertEqual(self.probe.submissions.count(('lost',True)), 1)
        self.assertEqual((responses[-1]['status'], responses[-1]['retryAfter']), (429,'10'))

    def test_environment_and_private_index(self):
        for key,value in [('PORT','4179'),('WEB3AI_PLUGIN','lab'),('WEB3AI_TEAM','1'),
                          ('WEB3AI_LITE_HOME','.'),('WEB3AI_HOME',str(self.home)),('WALLET_ISOLATED','1')]:
            with self.subTest(key=key), patch.dict(os.environ,{key:value}), self.assertRaises(ValueError):
                bridge.index_path()
        db = bridge.index_path()
        db.touch(0o600)
        os.link(db, self.home/'alias')
        with self.assertRaises(PermissionError):
            bridge.index_path()
        (self.home/'alias').unlink()
        (self.home/(bridge.DATABASE+'-wal')).symlink_to(db)
        with self.assertRaises(PermissionError):
            bridge.index_path()

    def test_wrong_checkpoint_stops_before_ready(self):
        class Wrong(Synthetic):
            def block(self, h):
                return '00'*32 if h == 102 else super().block(h)
        with patch.object(bridge,'Remote',Wrong), self.assertRaises(RuntimeError):
            with bridge.application():
                self.fail('accepted invalid checkpoint')


if __name__ == '__main__':
    unittest.main()
