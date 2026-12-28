"""Smoke-test the two deployed services twice. Only a synthetic loopback follower is used."""
from base64 import b64encode
from contextlib import closing, contextmanager
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'scripts/qa'))
from test_lite_bridge import Synthetic, TEAM, GENESIS, CHECKPOINT

HOST = 'market.example.org'
LOCAL = '127.0.0.1'
WALLET = '/api/extension/v1/status'
START = ['bash', 'deploy/seed/start.sh']


class RPC(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, req):
        op, args = req['method'], req['params']
        fixture = self.server.fixture
        if op == 'getblock':
            data = fixture._read_many(op, [args], None)[1][0]
        elif op == 'getrawtransaction':
            data = fixture.tx(fixture.heights[args[2]]).serialize().hex()
        elif op in self.server.fixed:
            data = self.server.fixed[op]
        elif op in ('getblockhash', 'getrawmempool', 'getmempoolinfo'):
            data = fixture.call(op, *args)
        else:
            self.server.unexpected.append(op)
            return dict(id=req['id'], error=dict(code=-32601, message='read only'))
        return dict(id=req['id'], result=data)

    def do_POST(self):
        if self.path != '/' or self.headers.get('Authorization') != self.server.authorization:
            self.send_error(401)
            return
        req = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        data = [self.reply(item) for item in req] if isinstance(req, list) else self.reply(req)
        body = json.dumps(data).encode()
        self.send_response(200)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@contextmanager
def follower(cookie):
    token = b'__cookie__:' + secrets.token_hex(32).encode()
    cookie.write_bytes(token)
    with ThreadingHTTPServer((LOCAL, 0), RPC) as rpc:
        rpc.authorization = 'Basic ' + b64encode(token).decode()
        rpc.fixture, rpc.unexpected = Synthetic(), []
        rpc.fixed = dict(getbestblockhash=TEAM,
            getnetworkinfo=dict(networkactive=True, connections=1, relayfee=0),
            getblockchaininfo=dict(initialblockdownload=False, blocks=2073, headers=2073, bestblockhash=TEAM),
            getpeerinfo=[dict(addr='127.0.0.1:24680', inbound=False, subver='XCR2Team102119', version=80000,
                              synced_blocks=2073, synced_headers=2073)],
            getxchainrules=dict(**rpc.fixture.rules(), signature_context='XCHAIN-xctest2-tx-v1',
                profile='xchain-v1-testnet2', pq_active=True, expiry_active=True, pq_check_points=48000,
                expiry_version=0x58430001, vm_budget_active=True, transaction_bytes=None,
                script_bytes=None, pq_unlock_bytes=None, standard_transaction_bytes=100000))
        thread = threading.Thread(target=rpc.serve_forever, daemon=True)
        thread.start()
        try:
            yield str(rpc.server_port)
            assert not rpc.unexpected, rpc.unexpected
        finally:
            rpc.shutdown()
            thread.join()


@contextmanager
def service(mode, env):
    proc = subprocess.Popen(START+[mode], cwd=ROOT, env=env, stdin=subprocess.DEVNULL, start_new_session=True)
    try:
        yield proc
    finally:
        if proc.poll() is None:
            proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
            raise


def wait(process, probe, name):
    end = time.monotonic() + 90
    while time.monotonic() < end:
        if process.poll() is not None:
            raise RuntimeError(f'{name} exited {process.returncode}')
        try:
            if value := probe():
                return value
        except (FileNotFoundError, ConnectionRefusedError, ConnectionResetError):
            pass
        time.sleep(.4)
    raise TimeoutError(name)


def pulse(home):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(4)
        sock.connect(str(home/'pulse.sock'))
        sock.sendall(b'{"op":"teamHealth"}\n')
        beat = json.loads(sock.makefile('rb').readline(2048))
        if beat['ready']:
            assert beat['tip'] == TEAM and beat['height'] == 2073
            return True


def get(port, path):
    headers = {'Host':HOST, 'X-Real-IP':'192.0.2.10', 'X-Forwarded-Proto':'https'}
    if path == WALLET:
        headers.update({'X-Web3AI-Wallet':'2.2', 'Origin':'chrome-extension://bpapooifejpapdoniekijamckafeijom'})
    with closing(HTTPConnection(LOCAL, port, timeout=10)) as conn:
        conn.request('GET', path, headers=headers)
        res = conn.getresponse()
        body = res.read()
        assert res.status == 200, (path, res.status, body[:200])
        return json.loads(body)


def run(root, rpc):
    with socket.socket() as unused:
        unused.bind((LOCAL, 0))
        port = unused.getsockname()[1]
    market = root/'market'
    env = dict(PATH=os.environ['PATH'], HOME=str(root), WEB3AI_PUBLIC_ORIGIN='https://'+HOST, PORT=str(port),
               WEB3AI_LITE_HOME=str(market), WEB3AI_PLUGIN='team', XCHAIN_STORE=str(market/'board.db'),
               WEB3AI_FOLLOWER_COOKIE=str(root/'.cookie'), WEB3AI_FOLLOWER_RPC=rpc,
               XCHAIN_PYTHON=str(ROOT/'.runtime/wallet-python/bin/python'))
    if 'XCHAIN_OPENSSL_LIB' in os.environ:
        env['XCHAIN_OPENSSL_LIB'] = os.environ['XCHAIN_OPENSSL_LIB']
    private = dict(env, WEB3AI_CLAIM_HOME=str(root/'claim'))
    for mode, config in [('init', private), ('check', env)]:
        subprocess.run(START+[mode], cwd=ROOT, env=config, check=True, timeout=60)
    for phase in ('start', 'restart'):
        with service('claim', private) as claim:
            wait(claim, lambda: pulse(market), 'claim')
            with service('web', env) as web:
                def read(path):
                    return wait(web, lambda: get(port, path), path)
                def wallet_ready():
                    sync = get(port, '/api/seed-config')['walletSync']
                    if sync['phase'] in ('indexing', 'checking'):
                        assert set(sync) == {'phase', 'height', 'target'}
                        assert 0 <= sync['height'] <= sync['target'] == 2073
                        assert (sync['phase'] == 'checking') == (sync['height'] == sync['target'])
                    else:
                        assert set(sync) == {'phase'} and sync['phase'] in ('starting', 'ready')
                    return sync['phase'] == 'ready'
                assert read('/api/chain-status') == dict(mode='xctest2', height=2073)
                state = read('/api/community')
                assert state['did'] == 'visitor' and state['chain']['guest'] and not state['trades']
                assert [i['did'] for i in state['identities']] == ['visitor']
                subprocess.run(START+['health'], cwd=ROOT, env=env, check=True, timeout=60)
                wait(web, wallet_ready, 'wallet initialization')
                status = get(port, WALLET)
                assert status['height'] == 2073 and status['genesis'] == GENESIS
                assert status['checkpoint'] == CHECKPOINT and status['teamAnchor'] == TEAM
                assert claim.poll() is None and web.poll() is None
                print(f'{phase} OK: claimant, gateway, visitor, wallet, xctest2 height 2073', flush=True)


if __name__ == '__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
        root = Path(tmp).resolve()
        with follower(root/'.cookie') as rpc:
            run(root, rpc)
