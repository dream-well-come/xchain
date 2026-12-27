"""Offline checks only. All process starts, service probes and remote commands are simulated."""
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
import io
import json
import os
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'team'))
import start


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.addCleanup(os.umask, os.umask(0o077))
        self.home = Path(folder.name).resolve()
        self.node = '/opt/bin/node'
        self.receipt = self.home/'team-trade-receipt.json'
        for name in ('identities.json', 'profiles.json', 'operator.json', 'access.json', 'board.db',
                     'chain.db', 'operator.db', 'extension-wallet.sqlite3'):
            (self.home/name).write_bytes(b'test fixture')
        self.argv = ['start.py', '--team', '--home', str(self.home)]
        self.plan = start.services(self.home, self.node)
        for target in ['start.subprocess.run', 'start.subprocess.Popen', 'start.http.client.HTTPConnection',
                       'start.shutil.which', 'start.sys.stdout', 'start.sys.stderr', 'start.sys.platform']:
            if target.endswith(('stdout', 'stderr')):
                mock = patch(target, io.StringIO())
            else:
                mock = patch(target, 'darwin') if target.endswith('platform') else patch(target)
            setattr(self, target.rsplit('.', 1)[-1], mock.start())
            self.addCleanup(mock.stop)
        self.which.return_value = self.node

    def invoke(self, argv):
        with patch.object(sys, 'argv', argv):
            start.main()

    def test_explicit_opt_in_and_existing_private_data(self):
        with self.assertRaises(SystemExit):
            self.invoke(['start.py'])
        (self.home/'profiles.json').chmod(0o644)
        with self.assertRaises(RuntimeError):
            self.invoke(self.argv)
        (self.home/'profiles.json').unlink()
        with self.assertRaises(FileNotFoundError):
            self.invoke(self.argv)
        self.run.assert_not_called()
        self.Popen.assert_not_called()

    def test_no_credentials_or_network_on_dry_run(self):
        with patch.object(start, 'listener', return_value=None), patch.object(Path, 'read_bytes', side_effect=AssertionError):
            self.invoke(self.argv + ['--dry-run'])
        self.assertFalse((self.home/'run').exists())
        self.Popen.assert_not_called()
        self.run.assert_not_called()
        self.HTTPConnection.assert_not_called()

    def test_only_one_refund_fixture_stays_protected_until_verified(self):
        self.assertNotIn('--qa-refund', self.plan[0].command)
        data = dict(mode='--team', network='xctest2', version=1, orders={'refund': {'status':'locked'}})
        self.receipt.write_text(json.dumps(data))
        claim = start.services(self.home, self.node)[0]
        self.assertIn('--qa-refund', claim.command)
        self.assertFalse(start.command_ok(self.home, claim, ' '.join(self.plan[0].command), start.ROOT))
        data['completedAt'] = '2026-12-27T02:00:00Z'
        self.receipt.write_text(json.dumps(data))
        self.assertTrue(start.pause_refund(self.home))
        data['orders']['refund']['refundCannotOpen'] = True
        self.receipt.write_text(json.dumps(data))
        self.assertFalse(start.pause_refund(self.home))
        self.assertTrue(start.command_ok(self.home, self.plan[0], ' '.join(claim.command), start.ROOT))

    def test_refuse_wrong_or_missing_receipt(self):
        self.receipt.write_text('{"mode":"--rehearse"}')
        with self.assertRaises(RuntimeError):
            start.pause_refund(self.home)
        self.receipt.unlink()
        (self.home/'team-trade.bin').touch()
        with self.assertRaises(RuntimeError):
            start.pause_refund(self.home)

    def test_conflicts_prevent_any_remote_job_or_launch(self):
        with patch.object(start, 'lsof', return_value=['p117', 'u'+str(os.getuid()), 'n*:4197']):
            with self.assertRaises(RuntimeError):
                self.invoke(self.argv)
        self.run.assert_not_called()
        self.Popen.assert_not_called()
        self.assertFalse(start.command_ok(self.home, self.plan[1], 'node unrelated.js', start.ROOT))
        self.assertFalse(start.command_ok(self.home, self.plan[2], ' '.join(self.plan[2].command), start.ROOT))

    def test_existing_services_are_reused_with_private_pids(self):
        ids = {s.name: 110 + i for i, s in enumerate(self.plan)}
        with patch.object(start, 'listener', side_effect=lambda home, s: ids[s.name]), \
                patch.object(start, 'identify', return_value=True), patch.object(start, 'health', return_value=True):
            for _ in range(2):
                self.invoke(self.argv)
        self.Popen.assert_not_called()
        for name, pid in ids.items():
            path = self.home/'run'/(name+'.pid')
            self.assertEqual(path.read_text().strip(), str(pid))
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        commands = [row.args[0] for row in self.run.call_args_list]
        self.assertEqual([x[2:] for x in commands if x[2].endswith('deploy.py')],
                         [['scripts/team/deploy.py','start']]*2)
        self.assertNotIn('enroll', str(commands))

    def test_stale_pid_discarded_only_if_original_process_no_longer_exists(self):
        item = self.plan[1]
        (self.home/'run').mkdir(mode=0o700)
        start.remember(self.home,item,919)
        with patch.object(start,'listener',return_value=None), patch.object(start,'identify',return_value=False):
            self.assertEqual(start.inspect(self.home,item),(None,False))
        with patch.object(start,'listener',return_value=None), patch.object(start,'identify',return_value=True):
            self.assertEqual(start.inspect(self.home,item),(919,False))
        self.Popen.assert_not_called()
        self.HTTPConnection.assert_not_called()

    def test_missing_services_plan_matches_expected_paths(self):
        self.Popen.return_value.pid = 991
        self.Popen.return_value.poll.return_value = None
        with patch.object(start, 'inspect', return_value=(None, False)), patch.object(start, 'listener', return_value=991), \
                patch.object(start, 'identify', return_value=True), patch.object(start, 'health', return_value=True):
            self.invoke(self.argv)
        self.assertEqual([row.args[0] for row in self.Popen.call_args_list], [s.command for s in self.plan])
        for row in self.Popen.call_args_list:
            self.assertTrue(row.kwargs['start_new_session'])
            env = row.kwargs['env']
            if 'MINDPACK_HOME' in env:
                self.assertEqual(env['MINDPACK_HOME'], str(self.home/'mindpack'))
                self.assertEqual(env['WEB3AI_MARKET_PORT'], '4197')
                self.assertNotIn('SSH_AUTH_SOCK', env)
            else:
                self.assertEqual(env['WEB3AI_HOME'], str(self.home))
                self.assertEqual(env['WEB3AI_TEAM'], '1')
                self.assertEqual(env['XCHAIN_STORE'], str(self.home/'board.db'))

    def test_claim_requires_fresh_tick_and_reads_only_status(self):
        with patch.object(start, 'private'), patch.object(start.socket, 'socket') as client:
            peer = client.return_value.__enter__.return_value
            line = peer.makefile.return_value.__enter__.return_value.readline
            status = dict(ready=True, network='xctest2', height=8000, tip='a'*64, ageMs=5000)
            for patch_data in [{'ready':False}, {'network':'demo'}, {'ageMs':30001}, {'ageMs':-1},
                               {'tip':''}, {'height':2}, {'ageMs':True}]:
                line.return_value = json.dumps({**status, **patch_data}).encode()+b'\n'
                self.assertFalse(start.health(self.plan[0], self.home))
            line.return_value = json.dumps(status).encode()+b'\n'
            self.assertTrue(start.health(self.plan[0], self.home))
            self.assertTrue(all(call.args == (b'{"op":"teamHealth"}\n',) for call in peer.sendall.call_args_list))
            self.HTTPConnection.assert_not_called()

    def test_health_checks_no_login_no_writes_and_wrong_network_rejected(self):
        conn = self.HTTPConnection.return_value
        res = conn.getresponse.return_value
        res.status, res.read.return_value = 401, b''
        self.assertFalse(start.health(self.plan[1], self.home))
        res.status = 200
        good = dict(network='xctest2', ready=True, height=5200, claimantAgeMs=5000)
        for fields in [{'height':0}, {'network':'demo'}, {'ready':False}, {'claimantAgeMs':30001}]:
            res.read.return_value = json.dumps({**good, **fields}).encode()
            self.assertFalse(start.health(self.plan[1], self.home))
        res.read.return_value = json.dumps(good).encode()
        self.assertTrue(start.health(self.plan[1], self.home))
        conn.request.assert_called_with('GET','/api/team-health',headers={'X-Web3AI-Probe':'r9'})
        res.status, res.read.return_value = 200, b'data-market-port="4178"'
        self.assertFalse(start.health(self.plan[2],self.home))
        res.read.return_value = b'data-market-port="4197"'
        self.assertTrue(start.health(self.plan[2],self.home))
        res.read.return_value = b'{"network":"demo"}'
        self.assertFalse(start.health(self.plan[3],self.home))
        res.read.return_value = json.dumps(dict(network='xctest2', teamAnchor=start.ANCHOR, height=5200)).encode()
        self.assertTrue(start.health(self.plan[3],self.home))
        for row in conn.request.call_args_list:
            self.assertEqual(row.args[0], 'GET')
            self.assertIn(row.args[1], ('/', '/api/team-health', '/v1/status'))


    def test_watch_never_replaces_an_offline_but_live_process(self):
        with patch.object(start,'inspect',return_value=(201,True)), \
             patch.object(start,'health',return_value=False), patch.object(start,'recover') as recover:
            self.assertEqual(start.probe_and_recover(self.home,self.plan), sorted(i.name for i in self.plan))
            recover.assert_not_called()

    def test_watch_only_restores_a_missing_process(self):
        (self.home/'run').mkdir(mode=0o700,exist_ok=True)
        with patch.object(start,'inspect',side_effect=[(1,True),(None,False),(2,True),(3,True)]), \
             patch.object(start,'health',return_value=True), patch.object(start,'recover') as recover:
            self.assertEqual(start.probe_and_recover(self.home,self.plan),[])
            recover.assert_called_once_with(self.home,self.plan[1])

    def test_watch_conflict_aborts_before_recovery(self):
        with patch.object(start,'inspect',side_effect=[(None,False), RuntimeError('mismatch')]), \
             patch.object(start,'recover') as recover:
            with self.assertRaises(RuntimeError):
                start.probe_and_recover(self.home,self.plan)
            recover.assert_not_called()


if __name__ == '__main__':
    unittest.main()
