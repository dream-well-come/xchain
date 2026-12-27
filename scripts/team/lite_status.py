"""Read-only consistency check for the integrated team wallet and loopback Lite services."""
import hashlib
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import sys
import time

from xchain.team import CHECKPOINT, GENESIS

ROOT = Path(__file__).resolve().parents[2]
ANCHOR = '59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6'


def get(port,path,*,origin=None,status=200,extension=False):
    c = HTTPConnection('127.0.0.1',port,timeout=24)
    try:
        headers = {'Origin':origin} if origin else {}
        if extension:
            headers['X-Web3AI-Wallet']='2.2'
        c.request('GET',path,headers=headers)
        response = c.getresponse()
        if response.status != status:
            raise RuntimeError(f'{port} HTTP {response.status}')
        return response.read(8*1024*1024)
    finally:
        c.close()


def check_assets():
    js = (ROOT/'market/community/src/wallet-release.js').read_text()
    package = json.loads(re.search(r'export const walletBuilds = (.*?);',js,re.S)[1])
    assert package['team']['id'] != package['isolated']['id']
    assert hashlib.sha256(get(4178,'/wallet-extension.zip')).hexdigest()==package['team']['sha256']
    assert b'127.0.0.1:4178' in get(4789,'/')
    get(4178,'/api/community',origin='http://127.0.0.1:4179',status=403)
    get(4178,'/api/wallet',status=401)
    get(4178,'/api/extension/v1/status',status=403)
    get(4178,'/api/extension/v1/status',origin='chrome-extension://'+package['isolated']['id'],status=403,extension=True)


def check_tip(home):
    market = json.loads(get(4178,'/api/community'))
    mode = json.loads(get(4178,'/api/chain-status'))
    wallet = json.loads(get(4178,'/api/extension/v1/status',extension=True))
    assert market['did']=='visitor' and not market['trades']
    chain = market['chain']
    assert chain['plugin'] and chain['guest'] and chain['team'] and not chain['isolated']
    assert mode['mode']==wallet['network']=='xctest2' and not wallet.get('lab')
    assert wallet['genesis']==GENESIS and wallet['checkpoint']==CHECKPOINT and wallet['teamAnchor']==ANCHOR
    with socket.socket(socket.AF_UNIX) as pulse:
        pulse.settimeout(3)
        pulse.connect(str(home/'pulse.sock'))
        pulse.sendall(b'{"op":"teamHealth"}\n')
        beat = json.loads(pulse.makefile('rb').readline(2048))
    db = sqlite3.connect((home/'chain.db').as_uri()+'?mode=ro',uri=True)
    try:
        h, tip = db.execute('SELECT h,hash FROM rc_blocks ORDER BY h DESC LIMIT 1').fetchone()
    finally:
        db.close()
    if (beat.get('ready') and beat['network']=='xctest2' and 0<=beat['ageMs']<=30_000
            and h==wallet['height']==beat['height']==mode['height']==chain['height'] and h>=2073
            and tip==wallet['tip']==beat['tip']):
        print('PASS xctest2',h,'market, wallet, claimant and index in sync. Heartbeat ms',beat['ageMs'])
        return True
    return False


def main():
    if not __debug__ or sys.argv[1:]:
        raise SystemExit('Run with the team SDK and assertions enabled')
    home = Path(os.environ['WEB3AI_LITE_HOME'])
    assert home.is_absolute() and home.resolve()==home and home.stat().st_uid==os.getuid()
    assert not home.stat().st_mode & 0o077
    check_assets()
    print('PASS team extension zip, MindPack pairing, guest and cross-origin restrictions')
    for _ in range(4):
        if check_tip(home):
            return
        time.sleep(4)
    raise SystemExit('Team tip or heartbeat not synchronized')


if __name__=='__main__':
    main()
