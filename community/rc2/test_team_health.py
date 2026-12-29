"""Read-only team status. No HTTP, SSH, local accounts, or durable chain data."""
import io
import socket
from tempfile import TemporaryDirectory
import json
import sqlite3
import unittest
from contextlib import redirect_stdout, redirect_stderr
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from claimant import Heartbeat, pulse_server, request
from chain import GENESIS
from gateway import gateway, team_health
from terms import MarketError


class TeamHealthTests(unittest.TestCase):
    def setUp(self):
        self.clock = 54
        self.beat = Heartbeat(lambda: self.clock)
        self.tip = 'c'*64
        self.rules = dict(network='xctest2', genesis=GENESIS, next_height=3512, tip=self.tip)
        self.chain = SimpleNamespace(height=3511, tip=self.tip, client=Mock(), db=sqlite3.connect(':memory:'))
        self.chain.client.rules.return_value = self.rules
        self.operator = SimpleNamespace(tick=Mock(return_value=True), chain=self.chain)
        self.chain.db.execute('CREATE TABLE rc_blocks(h INTEGER,hash TEXT)')
        self.chain.db.execute('INSERT INTO rc_blocks VALUES(3511,?)',(self.tip,))
        self.chain.db.execute('PRAGMA query_only=ON')
        self.addCleanup(self.chain.db.close)
        self.path = Path('/not-a-real-team-directory/chain.db')

    def test_only_completed_ticks_are_fresh(self):
        self.assertEqual(self.beat.read(), {'ready':False})
        self.beat.update(self.operator,None)
        self.clock += 15
        self.assertEqual(self.beat.read(), dict(network='xctest2', ready=True, height=3511,
                                                ageMs=15000, tip=self.tip))
        self.operator.tick.assert_called_once_with(None)
        self.clock += 16
        self.assertEqual(self.beat.read(), {'ready':False})
        self.beat.update(self.operator,None)
        self.assertTrue(self.beat.read()['ready'])
        self.operator.tick.return_value = False
        self.beat.update(self.operator,None)
        self.assertFalse(self.beat.read()['ready'])
        self.operator.tick.side_effect = OSError()
        with self.assertRaises(OSError):
            self.beat.update(self.operator,None)
        self.assertFalse(self.beat.read()['ready'])

    def test_probe_available_during_sync_without_touching_signer(self):
        self.beat.update(self.operator,None)
        self.clock += 3
        with TemporaryDirectory(dir='/tmp') as tmp:
            path=Path(tmp)/'pulse.sock'
            with pulse_server(path, self.beat):
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
                def probe_during_tick(_):
                    self.assertEqual(request(path, op='teamHealth')['ageMs'], 3000)
                    self.clock += 30
                    self.assertFalse(request(path, op='teamHealth')['ready'])
                    return True
                self.operator.tick.side_effect = probe_during_tick
                self.beat.update(self.operator, None)
                self.assertEqual(request(path,op='teamHealth')['ageMs'],0)
                with socket.socket(socket.AF_UNIX) as peer:
                    peer.settimeout(2)
                    peer.connect(str(path))
                    peer.sendall(b'{"op":"teamHealth","extra":1}\n')
                    self.assertEqual(peer.recv(10),b'')
                with socket.socket(socket.AF_UNIX) as peer:
                    peer.connect(str(path))
                    peer.sendall(b'{"op":"teamHealth"}\n')
                self.assertTrue(request(path,op='teamHealth')['ready'])
                self.assertEqual(self.operator.tick.call_count,2)
            self.assertFalse(path.exists())

    def test_probe_compares_live_team_tip_with_claimant_and_shared_index(self):
        self.beat.update(self.operator,None)
        with patch('gateway.request',return_value=self.beat.read()) as get:
            self.assertEqual(team_health(self.chain,self.path), dict(ready=True, network='xctest2',
                                                                      height=3511, claimantAgeMs=0))
            get.assert_called_once_with(self.path.parent/'pulse.sock',op='teamHealth')
        self.chain.client.rules.assert_called_once_with()
        self.operator.tick.assert_called_once_with(None)
        for bad in [dict(network='demo'),dict(genesis='0'*64),dict(next_height=2073),dict(tip='d'*64)]:
            self.chain.client.rules.return_value = dict(self.rules,**bad)
            with patch('gateway.request',return_value=self.beat.read()), self.assertRaises(MarketError):
                team_health(self.chain,self.path)
        self.chain.client.rules.return_value = self.rules
        for bad in [dict(ready=False),dict(ageMs=30001),dict(height=3510),dict(tip='e'*64)]:
            with patch('gateway.request',return_value=dict(self.beat.read(), **bad)), self.assertRaises(MarketError):
                team_health(self.chain,self.path)
        self.chain.client.rules.return_value = dict(self.rules,next_height=3513,tip='d'*64)
        with patch('gateway.request',return_value=dict(self.beat.read(),height=3512,tip='d'*64)), self.assertRaises(MarketError):
            team_health(self.chain,self.path)

    def test_gateway_refuses_non_team_and_additional_arguments(self):
        market = SimpleNamespace(team_funds={'fixture':True}, chain=self.chain)
        def probe(sandbox=None, **extra):
            inp = io.StringIO(json.dumps(dict(op='teamHealth',**extra))+'\n')
            out = io.StringIO()
            with patch('sys.stdin',inp), redirect_stdout(out), redirect_stderr(io.StringIO()):
                gateway(market,self.path,None,sandbox)
            return json.loads(out.getvalue().splitlines()[1])
        self.beat.update(self.operator,None)
        with patch('gateway.request',return_value=self.beat.read()) as get:
            self.assertIn('error',probe(True))
            self.assertIn('error',probe(did='test'))
            self.assertIn('error',probe(data={'value':'test'}))
            get.assert_not_called()
            self.assertEqual(set(probe()['result']), {'ready','network','height','claimantAgeMs'})
            market.team_funds = {}
            self.assertIn('error',probe())
            self.assertEqual(get.call_count,1)


if __name__ == '__main__':
    unittest.main()
