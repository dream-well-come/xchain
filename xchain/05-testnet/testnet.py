#!/usr/bin/env python3
"""Offline-first Testnet 2 launcher. Only connects to explicit loopback endpoints."""
import argparse, hashlib, json, os, platform, subprocess, time
from pathlib import Path
HERE = Path(__file__).resolve().parent
NET = json.loads((HERE/'network.json').read_text())
CHAIN = 'xctest2'
PIN = '514f3100cc9c337459762a37d658d8c646fadc1b9aa57a282ab6372f00f24d9e'


def require(ok, why):
    if not ok:
        raise ValueError(why)


def check_genesis():
    require(NET['genesis']==PIN and NET['network']==CHAIN and NET['rehearsal'] is True, 'wrong manifest')
    raw = bytes.fromhex((HERE/'genesis.hex').read_text().strip())
    digest=lambda b:hashlib.sha256(hashlib.sha256(b).digest()).digest()
    require(len(raw)>81 and raw[80]==1 and raw[4:36]==bytes(32), 'wrong genesis shape')
    require(raw[36:68]==digest(raw[81:]) and digest(raw[:80])[::-1].hex()==PIN,'genesis mismatch')
    require(int.from_bytes(raw[68:72],'little')==NET['genesis_time'],'unexpected genesis time')
    return dict(network=CHAIN,genesis=PIN,time=NET['genesis_time'],bytes=len(raw),rehearsal=True)


def endpoints(path, port):
    result=[]
    if path:
        for line in Path(path).read_text().splitlines():
            line=line.split('#',1)[0].strip()
            if not line: continue
            host,_,num=line.partition(':')
            require(host=='127.0.0.1' and num.isdecimal() and 1024<=int(num)<=65535 and int(num)!=port, 'invalid rehearsal peer')
            if line not in result: result.append(line)
        require(result,'empty peer list')
    return result


def verify(rules, policy=None):
    for key in ('network','genesis','profile','address_prefix','signature_context','pow_algorithm',
                'target_spacing','block_floor_bytes','expiry_version','expiry_active','pq_active','pq_check_points'):
        require(key in rules and type(rules[key])==type(NET[key]) and rules[key]==NET[key], 'unexpected '+key)
    for key in ('transaction_bytes','script_bytes','pq_unlock_bytes'):
        require(key in rules and rules[key] is None, 'unexpected cap '+key)
    require(rules['next_block_validation_bytes']==2*rules['next_block_bytes'], 'invalid budget')
    if policy: require(rules['standard_transaction_bytes']==NET['relay_bytes'][policy], 'relay profile mismatch')


def binaries():
    kind='macos-arm64' if platform.system()=='Darwin' else 'linux-x86_64'
    return HERE.parent/'01-node'/kind/'bin'


def arguments(binary, datadir, port, rpc, policy, seeds=None):
    require(1024<=port<=65535 and 1024<=rpc<=65535 and port!=rpc,'invalid ports')
    peers=endpoints(seeds,port)
    require(not datadir.is_symlink(), 'use a real directory')
    datadir.mkdir(mode=0o700,parents=True,exist_ok=True)
    require(not any((datadir/n).exists() or (datadir/n).is_symlink() for n in
                    ['bitcoin.conf','xctest','regtest','xcpriv','blocks','chainstate']), 'use a dedicated data directory')
    require(not (datadir/CHAIN).is_symlink(), 'unexpected data link')
    if any(datadir.iterdir()):
        marker=datadir/CHAIN/'xchain-v1.id'
        require(marker.is_file() and not marker.is_symlink() and marker.read_text().strip()==
                ':'.join([NET['profile'],CHAIN,NET['signature_context'],PIN]),'missing or mismatched rehearsal identity')
    return [str(binary),'-xctest2','-datadir='+str(datadir.absolute()),'-server=1','-listen=1',
            '-bind=127.0.0.1:'+str(port),'-port='+str(port),'-rpcport='+str(rpc),
            '-rpcbind=127.0.0.1','-rpcallowip=127.0.0.1','-dns=0','-dnsseed=0','-discover=0',
            '-listenonion=0','-onlynet=ipv4','-acceptnonstdtxn=0','-txindex=1','-par=2','-dbcache=64',
            '-printtoconsole=0','-xchainrelaybytes='+str(NET['relay_bytes'][policy])]+['-connect='+p for p in peers or ['0']]


def main():
    os.umask(0o077)
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['genesis','start','ready','status','mine','stop'])
    parser.add_argument('--bin',type=Path,default=binaries())
    parser.add_argument('--data',type=Path)
    parser.add_argument('--port',type=int,default=NET['p2p_port'])
    parser.add_argument('--rpc',type=int,default=NET['rpc_port'])
    parser.add_argument('--seeds',type=Path)
    parser.add_argument('--policy',choices=list(NET['relay_bytes']),default='ordinary')
    parser.add_argument('--address')
    parser.add_argument('--blocks',type=int,default=1)
    o=parser.parse_args()
    genesis=check_genesis()
    if o.action=='genesis':
        print(json.dumps(genesis)); return
    require(o.data is not None, '--data is required')
    if o.action=='start':
        exe=(o.bin/'bitcoind').resolve(strict=True)
        require(NET['profile'] in subprocess.check_output([str(exe),'-version'],text=True), 'wrong binary')
        os.execv(exe, arguments(exe,o.data,o.port,o.rpc,o.policy,o.seeds))
    # bitcoin-cli can create network directories just by starting. Never call
    # it while a fresh node is still checking that its data directory is empty.
    marker=o.data/CHAIN/'xchain-v1.id'
    cookie=o.data/CHAIN/'.cookie'
    if o.action=='ready':
        deadline=time.monotonic()+90
        while not (marker.is_file() and cookie.is_file()):
            require(time.monotonic()<deadline,'startup timeout, inspect the local node log')
            time.sleep(.1)
    require(o.data.is_dir() and not o.data.is_symlink() and not (o.data/CHAIN).is_symlink()
            and not (o.data/'bitcoin.conf').exists() and not (o.data/'bitcoin.conf').is_symlink()
            and marker.is_file() and not marker.is_symlink()
            and marker.read_text().strip()==':'.join([NET['profile'],CHAIN,NET['signature_context'],PIN])
            and cookie.is_file() and not cookie.is_symlink(),'node not ready or wrong data directory')
    def cli(*args):
        return subprocess.check_output([str(o.bin/'bitcoin-cli'),'-xctest2','-datadir='+str(o.data.absolute()),
                '-rpcconnect=127.0.0.1','-rpcport='+str(o.rpc),*map(str,args)],text=True,timeout=300).strip()
    rules=json.loads(cli('-rpcwait','-rpcwaittimeout=90','getxchainrules') if o.action=='ready' else cli('getxchainrules'))
    verify(rules)
    if o.action=='ready': print(rules['genesis'])
    if o.action=='status': print(json.dumps(rules,indent=2))
    if o.action=='stop': print(cli('stop'))
    if o.action=='mine':
        require(o.address and o.address.startswith('xctesttwo:') and 1<=o.blocks<=110,'use a test address and 1 to 110 blocks')
        print(cli('generatetoaddress',o.blocks,o.address))
if __name__=='__main__':
    main()
