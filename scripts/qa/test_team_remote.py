"""Transport contract with local anonymous pipes. Never starts SSH or opens user databases."""
import sys
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'team'))
import remote

# Always use an isolated Python interpreter. No files, sockets, team keys or external commands.
MOCK = """
import json,os,sys,time

def reply(req, result):
    return json.dumps(dict(id=req['id'], result=result)).encode()+b'\\n'

for raw in sys.stdin.buffer:
    req=json.loads(raw)
    arg=req['arg']
    if arg=='partial':
        os.write(1,b'{"id":')
        time.sleep(6)
    elif arg=='slow':
        for ch in reply(req,True):
            os.write(1,bytes([ch]))
            time.sleep(.1)
    elif arg=='eof':
        os.write(1,b'{"id":')
        break
    elif arg=='bad':
        print('bad json')
    elif arg=='wrong':
        print(json.dumps(dict(id=req["id"]+1,result=True)))
    elif arg=='oversize':
        print('x'*512)
    elif arg=='rpc':
        print(json.dumps(dict(code='tip-changed',failure='RPCError')))
    elif arg=='decimal':
        print(json.dumps(dict(id=req['id'],result={'decimalAmount':'0.00001000'})))
    elif arg=='pause':
        os.write(1, reply(req,True))
        time.sleep(6)
    else:
        os.write(1,reply(req,arg))
"""


class RemoteTests(unittest.TestCase):
    def setUp(self):
        self.spawn = self.enterContext(patch.object(remote, 'worker',
            return_value=[sys.executable,'-IBu','-c',MOCK]))
        self.client = remote.Remote()
        self.client.job_timeout = 3
        self.addCleanup(self.client.close)

    def test_read_write_fragmentation_reuse_and_close(self):
        message = 'a'*200000
        self.assertEqual(self.client.job('entries', message), message)
        process = self.client.proc
        self.assertEqual(self.client.job('rates','decimal'),Decimal('0.00001000'))
        self.assertIs(self.client.proc,process)
        self.spawn.assert_called_once_with('run')
        self.client.close()
        self.assertIsNone(self.client.proc)
        self.assertTrue(process.stdin.closed and process.stdout.closed)
        self.assertIsNotNone(process.poll())

    def test_partial_eof_correlation_malformed_and_size_drop_old_channel(self):
        for mode in ('eof','wrong','bad','oversize'):
            with self.subTest(mode=mode), patch.object(remote,'MAX_REPLY',128):
                self.assertEqual(self.client.job('head','known'),'known')
                old = self.client.proc
                with self.assertRaises(ConnectionError):
                    self.client.job('submit',mode)
                self.assertIsNone(self.client.proc)
                self.assertIsNotNone(old.poll())
        self.assertEqual(self.spawn.call_count,4)

    def test_deadline_covers_silence_partial_line_and_slow_stream(self):
        for index, mode in enumerate(('partial','slow'),1):
            self.client.job_timeout = 3
            self.assertTrue(self.client.job('health',True))
            old = self.client.proc
            self.client.job_timeout = .35
            started = time.monotonic()
            with self.subTest(mode=mode), self.assertRaisesRegex(ConnectionError,'核对原交易'):
                self.client.job('submit',mode)
            self.assertLess(time.monotonic()-started,1.8)
            self.assertIsNone(self.client.proc)
            self.assertIsNotNone(old.poll())
            self.assertEqual(self.spawn.call_count,index)  # No automatic reconnect or submit.
        self.client.job_timeout = 3
        self.assertEqual(self.client.job('head','new request'),'new request')
        self.assertEqual(self.spawn.call_count,3)

    def test_full_pipe_and_silent_worker_are_bounded(self):
        for payload in ('quiet','x'*200000):
            self.client.job_timeout = 3
            self.assertTrue(self.client.job('health','pause'))
            self.client.job_timeout = .25
            started = time.monotonic()
            with self.assertRaises(ConnectionError):
                self.client.job('submit',payload)
            self.assertLess(time.monotonic()-started,1.8)
            self.assertIsNone(self.client.proc)
        self.assertEqual(self.spawn.call_count,2)

    def test_concurrent_callers_are_matched_and_queue_can_time_out(self):
        with ThreadPoolExecutor(max_workers=6) as pool:
            self.assertEqual(list(pool.map(lambda i:self.client.job('hash',i),range(40))),list(range(40)))
        with self.client.lock:
            self.client.job_timeout = .1
            with self.assertRaises(ConnectionError):
                self.client.job('submit','never sent')
        self.client.job_timeout = 3
        self.assertEqual(self.client.job('head','still valid'),'still valid')
        self.spawn.assert_called_once_with('run')

    def test_rpc_failure_has_code_without_replay(self):
        with self.assertRaises(remote.RPCError) as err:
            self.client.job('blocks','rpc')
        self.assertEqual(err.exception.code,'tip-changed')
        self.assertTrue(self.client.job('health',True))
        self.spawn.assert_called_once_with('run')


if __name__ == '__main__':
    unittest.main()
