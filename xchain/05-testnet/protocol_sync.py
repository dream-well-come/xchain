#!/usr/bin/env python3
"""Start an independent Testnet 2 cluster and verify complete confirmed protocol history."""
import argparse, hashlib, json, os, subprocess, sys, time
from pathlib import Path
from contextlib import ExitStack
from testnet import HERE, PIN, verify, check_genesis, require
from rehearse import wait
from xchain import Client, Transaction
sys.path.insert(0,str(HERE.parent/'03-protocol'))
from verify_protocol import exercise


def main():
    os.umask(0o077)
    p=argparse.ArgumentParser()
    p.add_argument('--bin',type=Path,required=True)
    p.add_argument('--work',type=Path,required=True)
    p.add_argument('--first-port',default=25301,type=int)
    o=p.parse_args()
    base=o.work.resolve()
    base.mkdir(parents=True,exist_ok=False)
    binary=o.bin.resolve()
    check_genesis()
    result={'same_machine':True, 'genesis':PIN,'network':'xctest2',
            'node_sha256':hashlib.sha256((binary/'bitcoind').read_bytes()).hexdigest(),
            'clean_exits':[], 'nodes':[]}
    with ExitStack() as stack:
        def launch(i,seed):
            path=base/str(i)
            port=o.first_port+2*i
            args=[sys.executable,'-B',str(HERE/'testnet.py'),'start','--bin',str(binary),
                  '--data',str(path),'--port',str(port),'--rpc',str(port+1)]
            if seed is not None:
                # The first entry is deliberately unavailable. The second is an active boot node.
                seedfile=base/f'peers-{i}.txt'
                seedfile.write_text(f'127.0.0.1:{o.first_port+8}\n127.0.0.1:{o.first_port+2*seed}\n')
                args+=['--seeds',str(seedfile)]
            client=Client(port+1,cookie=path/'xctest2'/'.cookie',genesis=PIN,timeout=150)
            with (base/f'start-{i}.log').open('xb') as f:
                proc=subprocess.Popen(args,cwd=base,stdin=subprocess.DEVNULL,stdout=f,stderr=subprocess.STDOUT)
            def close():
                if proc.poll() is None:
                    try: client.call('stop')
                    except Exception: proc.terminate()
                try: proc.wait(timeout=45)
                except subprocess.TimeoutExpired: proc.terminate();proc.wait(timeout=20)
                result['clean_exits'].append(proc.returncode)
            stack.callback(close)
            wait(proc,lambda:client.cookie.exists() and client.call('getblockcount')>=0)
            verify(client.rules(),'ordinary')
            return proc,client
        proc,lead=launch(0,None)
        r=exercise(lead,1440)
        require(r['index_replayed'] and r['fees']+r['final_test_balance']==r['initial_credit'],'inconsistent receipts')
        # Preserve the complete, independently reconcilable ledger from the leader.
        result.update({k:r[k] for k in ('final_height', 'tip', 'fees', 'events', 'index_replayed',
                       'checked_outputs', 'initial_output', 'initial_credit', 'final_utxos',
                       'final_test_balance', 'rewind_height', 'delay')})
        result.update(height=r['final_height'], rejected=r['expected_rejections'])
        def confirm(n):
            require(n.call('getblockcount')==r['final_height'],'height mismatch')
            chain=hashlib.sha256()
            for height in range(r['final_height']+1):
                chain.update(bytes.fromhex(n.call('getblockhash',height)))
            tree=hashlib.sha256()
            for item in r['events']:
                h=n.call('getblockhash',item['height'])
                require(item['txid'] in n.call('getblock',h)['tx'],'missing protocol event')
                raw=bytes.fromhex(n.call('getrawtransaction',item['txid'],False,h))
                tx=Transaction.parse(raw)
                require(tx.txid==item['txid'] and tx.serialize()==raw and len(raw)==item['length'],'mismatched transaction')
                tree.update(bytes.fromhex(tx.txid))
            ledger=n.call('gettxoutsetinfo')
            require(ledger['bestblock']==r['tip'] and n.call('getrawmempool')==[],'unsettled ledger')
            require(n.call('verifychain',4,0),'chain validation')
            return dict(block_history=chain.hexdigest(),transactions=tree.hexdigest(),events=len(r['events']),
                        utxo=ledger['hash_serialized_3'],outputs=ledger['txouts'])
        result['nodes'].append(confirm(lead))
        for i in (1,2):
            # C joins via B, never via the original miner A.
            proc,peer=launch(i,i-1)
            wait(proc,lambda:peer.call('getbestblockhash')==r['tip'],180)
            require(all(x['addr'].startswith('127.0.0.1:') for x in peer.call('getpeerinfo')),'unexpected peer')
            result['nodes'].append(confirm(peer))
            require(result['nodes'][-1]==result['nodes'][0],'different replay')
    require(result['clean_exits']==[0,0,0],'unclean exit')
    (base/'results.json').write_text(json.dumps(result,indent=2)+'\n')
    print('Three nodes agreed on',len(result['events']),'transactions at height',result['height'])
if __name__=='__main__': main()
