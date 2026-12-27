"""Launch the integrated wallet/backend.py against a loopback RPC fixture.

Never tests a configured service or an existing database. Only /v1/status is queried.
"""
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time

import httpx
from xchain.team import CHECKPOINT, GENESIS

ROOT = Path(__file__).resolve().parents[2]
HOST = '127.0.0.1'
PORT = 24961
TIP = '9c' * 32
ANCHOR = '59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6'


class Follower(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        method, args = request['method'], request['params']
        self.server.seen.append(method)
        fault = self.server.fault
        h = 2072 if fault == 'short' else 2073
        peer = dict(addr=f'{HOST}:{self.server.peer}', inbound=False, subver='XCR2Team102119',
                    version=80000, synced_headers=h, synced_blocks=h, startingheight=102)
        hashes = {0: GENESIS, 102: CHECKPOINT, 2073: ANCHOR}
        if fault == 'checkpoint':
            hashes[102] = '00' * 32
        if fault == 'anchor':
            hashes[2073] = '00' * 32
        methods = {
            'getxchainrules': dict(network='xctest2', genesis=GENESIS,
                signature_context='XCHAIN-xctest2-tx-v1', profile='xchain-v1-testnet2',
                pq_active=True, expiry_active=True, pq_check_points=48000,
                expiry_version=0x58430001, vm_budget_active=True, transaction_bytes=None,
                script_bytes=None, pq_unlock_bytes=None, tip=TIP, next_height=h + 1),
            'getnetworkinfo': dict(networkactive=fault != 'offline', connections=1),
            'getpeerinfo': [peer],
            'getblockchaininfo': dict(blocks=h, headers=h, initialblockdownload=False, bestblockhash=TIP),
            'getbestblockhash': TIP,
            'getmempoolinfo': dict(mempoolminfee=0.00001),
        }
        if method == 'getblockhash':
            result = hashes[args[0]]
        elif method in methods:
            result = methods[method]
        else:
            self.server.unexpected = True
            self.send_error(400)
            return
        body = json.dumps(dict(id=request['id'], result=result, error=None)).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def run(browser=False):
    if not __debug__:
        raise SystemExit('Assertions required')
    with socket.socket() as check:
        check.bind((HOST, PORT))  # Fail before starting if a service already owns the port.
    with tempfile.TemporaryDirectory(prefix='wallet-qa-') as temp, HTTPServer((HOST, 0), Follower) as rpc:
        root = Path(temp)
        rpc.fault, rpc.unexpected, rpc.seen = '', False, []
        rpc.peer = 24690 if rpc.server_port != 24690 else 24691
        thread = threading.Thread(target=rpc.serve_forever, daemon=True)
        thread.start()
        cookie = root / '.cookie'
        cookie.write_text('__cookie__:local-test-fixture')
        env = dict(PATH=os.environ['PATH'], HOME=temp, TMPDIR=temp, WALLET_COOKIE=str(cookie),
                   WALLET_DB=str(root/'wallet.db'), WALLET_HOST=f'{HOST}:{PORT}',
                   WALLET_PEER_PORT=str(rpc.peer), WALLET_NODE_PORT=str(rpc.server_port),
                   XCHAIN_OPENSSL_LIB=str(ROOT/'.runtime/lib/libcrypto.3.dylib'))
        proc = subprocess.Popen([sys.executable, '-IB', str(ROOT/'wallet/backend.py')],
                                env=env, cwd=temp, stdin=subprocess.DEVNULL)
        try:
            with httpx.Client(base_url=f'http://{HOST}:{PORT}', trust_env=False, timeout=10) as http:
                for i in range(300):
                    assert proc.poll() is None, 'backend did not start'
                    try:
                        response = http.get('/v1/status')
                        break
                    except httpx.ConnectError:
                        time.sleep(.1)
                else:
                    raise TimeoutError('wallet API startup timeout')
                assert response.status_code == 200 and rpc.seen and (root/'wallet.db').is_file()
                assert response.json() == dict(network='xctest2', teamAnchor=ANCHOR, genesis=GENESIS,
                    checkpoint=CHECKPOINT, height=2073, tip=TIP, feePerKb=1000, dust=3829)
                print('PASS 集成 wallet/backend.py 与团队 SDK 启动。模拟跟随节点，状态 200，高度 2073，两个历史锚点匹配')
                for origin in ['https://example.org', 'chrome-extension://' + 'a'*32]:
                    assert http.get('/v1/status', headers={'Origin':origin}).status_code == 403
                print('PASS 拒绝外部网页及其他浏览器扩展来源')
                if browser:
                    subprocess.run(['node',str(ROOT/'scripts/qa/verify-wallet-loopback.cjs')],
                                   env={**os.environ, 'WEB3AI_TEST_RPC':'temporary'},
                                   check=True, stdin=subprocess.DEVNULL, timeout=75)
                for fault in ['offline', 'checkpoint', 'short', 'anchor', '']:
                    rpc.fault = fault
                    res = http.get('/v1/status')
                    assert res.status_code == (503 if fault else 200)
                    assert res.headers['cache-control'] == 'no-store'
                    if fault:
                        assert set(res.json()) == {'detail'}
                    else:
                        assert res.json() == response.json()
                    print('PASS', fault or 'recovered', res.status_code)
                assert not rpc.unexpected and all(n.startswith('get') for n in rpc.seen)
                print('PASS 仅访问临时本机 RPC，全部只读，未连接团队节点')
        finally:
            if proc.poll() is None:
                proc.terminate()
            try:
                proc.wait(15)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
            rpc.shutdown()
            thread.join(5)


if __name__ == '__main__':
    if sys.argv[1:] not in ([], ['--browser']):
        raise SystemExit('Usage: verify-wallet-backend.py [--browser]')
    run(bool(sys.argv[1:]))
