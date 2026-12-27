#!/usr/bin/env python3
"""Two-run, isolated, empty-start rehearsal with a deliberately late joining node."""
import argparse, hashlib, json, os, sys, subprocess, tempfile, time
from pathlib import Path
from testnet import PIN, HERE, check_genesis, require, verify, endpoints
from xchain import Client, RPCError, Key, TxInput, TxOutput, Transaction, address, p2pqh, address_script


def wait(proc, check, timeout=100):
    end=time.monotonic()+timeout
    while True:
        require(proc.poll() is None,'unexpected exit')
        try:
            if check(): return
        except RPCError as error:
            if error.code != -28:
                raise
        except (ConnectionError, OSError): pass
        require(time.monotonic()<end,'timeout')
        time.sleep(.2)


def rehearse(folder, binary, first):
    folder.mkdir(mode=0o700)
    procs={}
    clients={}
    result={'start_genesis':check_genesis(),'tests':[], 'node_sha256':hashlib.sha256((binary/'bitcoind').read_bytes()).hexdigest()}
    seeds=folder/'seeds.txt'
    seeds.write_text(f'127.0.0.1:{first}\n')
    def start(idx, role='ordinary',join=True):
        data=folder/str(idx)
        port=first+idx*2
        cmd=[sys.executable,'-B',str(HERE/'testnet.py'),'start','--bin',str(binary),'--data',str(data),
             '--port',str(port),'--rpc',str(port+1),'--policy',role]
        if join: cmd.extend(['--seeds',str(seeds)])
        client=Client(port+1,cookie=data/'xctest2'/'.cookie',genesis=PIN,timeout=90)
        with (folder/f'node-{idx}.log').open('ab') as f:
            p=subprocess.Popen(cmd,cwd=folder,stdout=f,stderr=subprocess.STDOUT,stdin=subprocess.DEVNULL)
        clients[idx]=client
        procs[idx]=p
        wait(p,lambda:client.cookie.exists() and client.call('getblockcount')>=0)
        verify(client.rules(),role)
        return client
    def stop(idx):
        p=procs.pop(idx)
        try:
            if p.poll() is None: clients[idx].call('stop')
        finally:
            try: rc=p.wait(timeout=20)
            except subprocess.TimeoutExpired:
                p.terminate()
                p.wait(timeout=15)
                raise
        require(rc==0,'unclean exit')
    def sync():
        tip=clients[0].call('getbestblockhash')
        for i,proc in procs.items():
            wait(proc,lambda:clients[i].call('getbestblockhash')==tip)
            require(all(r['addr'].startswith('127.0.0.1:') for r in clients[i].call('getpeerinfo')), 'unexpected peer')
        return tip
    def mine(n):
        h=miner.call('generatetoaddress',n,dest)
        require(len(h)==n,'incomplete mining')
        return h
    try:
        key=Key.generate()
        dest=address(key.pubkey)
        miner=start(0,'large',False)
        hashes=mine(101)
        follower=start(1)
        require(sync()==hashes[-1],'cold join')
        result['tests'].append('join-from-empty')
        coinbase=miner.call('getblock',hashes[0])['tx'][0]
        prev=miner.get_output(coinbase,0)
        require(prev.amount==5_000_000_000 and prev.script==p2pqh(key.pubkey),'reward')
        t=Transaction([TxInput(coinbase,0)],[TxOutput(prev.amount-20000,p2pqh(key.pubkey))],expiry=102)
        wrong=t.sign(0,prev,key,network='xcpriv')
        require(not miner.call('testmempoolaccept',[wrong.serialize().hex()])[0]['allowed'],'incorrect signature context accepted')
        try: address_script(address(key.pubkey,'xcpriv'))
        except ValueError: pass
        else: raise ValueError('incorrect address context accepted')
        result['tests'].append('reject-other-network-signature-and-address')
        tx=t.sign(0,prev,key)
        require(follower.broadcast(tx)==tx.txid,'submit')
        wait(procs[0],lambda:tx.txid in miner.call('getrawmempool'))
        h=mine(1)[0]
        require(sync()==h and tx.txid in miner.call('getblock',h)['tx'],'confirm at expiry')
        result.update(tx=tx.txid, confirmed_height=102)
        result['tests'].append('sdk-payment-at-expiry')
        stop(1)
        mine(3)
        follower=start(1)
        sync()
        result['tests'].append('restart-and-catch-up')
        newcomer=start(2)
        result['tip']=sync()
        checks=[c.call('gettxoutsetinfo') for c in (miner,follower,newcomer)]
        require(len({r['hash_serialized_3'] for r in checks})==1 and all(r['height']==105 for r in checks),'ledger mismatch')
        require(all(c.call('getrawmempool')==[] and c.call('verifychain',4,10) for c in clients.values()),'verification failed')
        result.update(height=105,utxo=checks[0]['hash_serialized_3'],outputs=checks[0]['txouts'])
        result['tests'].append('third-node-from-genesis-and-replay')
    finally:
        for n in list(reversed(list(procs))):
            stop(n)
    result['clean_exit']=True
    return result


if __name__=='__main__':
    os.umask(0o077)
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--bin',required=True,type=Path)
    p.add_argument('--work',required=True,type=Path)
    p.add_argument('--first-port',type=int,default=25201)
    a=p.parse_args()
    run=a.work.resolve()
    run.mkdir(exist_ok=False,parents=True)
    final=[]
    for i in range(2):
        sample=rehearse(run/str(i),a.bin.resolve(strict=True),a.first_port+10*i)
        final.append(sample)
        (run/f'run-{i}.json').write_text(json.dumps(sample,indent=2)+'\n')
        print(i, sample['height'], sample['clean_exit'],flush=True)
    require(final[0]['tip']!=final[1]['tip'],'replayed a previous run')
    (run/'results.json').write_text(json.dumps(dict(independent=True,runs=final),indent=2)+'\n')
