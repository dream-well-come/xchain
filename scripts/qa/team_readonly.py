"""Use only a disposable observer and the authorized team loopback P2P seed."""
import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time

from xchain import Client, RPCError
from team import GENESIS, team_client, replay
from chain import TipChanged

ROOT = Path(__file__).resolve().parents[2]


def observe(folder):
    data = folder/'data'
    seed = folder/'seed'
    seed.write_text('127.0.0.1:24680\n')
    with socket.socket() as a, socket.socket() as b:
        a.bind(('127.0.0.1', 0))
        b.bind(('127.0.0.1', 0))
        p2p, rpc = a.getsockname()[1], b.getsockname()[1]
    cmd = [sys.executable, '-IB', str(ROOT/'xchain/05-testnet/testnet.py'),
           'start', '--bin', str(ROOT/'linux'), '--data', str(data), '--seeds', str(seed),
           '--port', str(p2p), '--rpc', str(rpc)]
    cookie = data/'xctest2/.cookie'
    client = Client(rpc, cookie=cookie, genesis=GENESIS, timeout=60)
    node = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    try:
        deadline = time.monotonic()+360
        report_at = 0
        while time.monotonic() < deadline:
            assert node.poll() is None, 'observer exited early'
            time.sleep(.4)
            if not cookie.exists():
                continue
            try:
                info = client.call('getblockchaininfo')
                peers = [p for p in client.call('getpeerinfo')
                         if not p['inbound'] and p['addr']=='127.0.0.1:24680']
            except RPCError as error:
                if error.code == -28:
                    continue
                raise
            except OSError:
                continue
            if time.monotonic() >= report_at:
                print('observer progress',info['blocks'],info['headers'],'peer height',
                      peers[0]['startingheight'] if peers else 'not connected',flush=True)
                report_at=time.monotonic()+20
            if peers and info['blocks'] >= max(253, info['headers'], peers[0]['startingheight']):
                break
        else:
            raise TimeoutError('team P2P synchronization')
        client = team_client(data, rpc, server_local=True)
        call = client.call
        assert call('getblockhash',253)=='79f9bf84d2db379ff54be842dbf0dcb22a465df4aab54cbdaaa51b77fa6ca731'
        assert call('verifychain',4,0)
        print('team genesis, peer, 102, 253 and full verifychain OK', flush=True)
        old = json.loads((ROOT/'history.json').read_text())
        assert call('getblockhash',808) == old['tip'], 'historical snapshot differs'
        for height, txid in old['rows']:
            assert txid in call('getblock', call('getblockhash',height),1)['tx']
        print('historical transactions reconfirmed:',len(old['rows']),flush=True)
        for attempt in range(3):
            before = call('getbestblockhash')
            try:
                state = replay(client)
            except (TipChanged, ValueError):
                if attempt==2 or before==call('getbestblockhash'):
                    raise
                continue
            if state['tip'] == call('getbestblockhash'):
                print('team replay', json.dumps(state), flush=True)
                return
        raise RuntimeError('unstable tip during replay')
    finally:
        if node.poll() is None:
            node.terminate()
        status = node.wait(timeout=90)
        print('observer exit',status,flush=True)
        assert status == 0


if __name__ == '__main__':
    if not __debug__ or sys.argv[1:] != ['--team-readonly']:
        raise SystemExit('requires explicit team observer mode and assertions')
    with tempfile.TemporaryDirectory(dir=ROOT, prefix='observer-') as work:
        observe(Path(work))
