"""仅用于新建隔离节点。测试币、自动出块和内存签字器不进入外接节点路径。"""
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from xchain import COIN, Client, RPCError, Key, TxOutput, p2pqh, address
from xchain.protocol import Account, Coin, fund
from chain import Chain, GENESIS
from claimant import request
from market import Market, Wallet, register
from terms import Policy, require


@contextmanager
def temporary_root():
    # 优先使用系统临时目录。macOS 的 Unix 套接字路径最多 103 字节。
    base = tempfile.gettempdir()
    if len(os.fsencode(base)) > 76 and Path('/tmp').is_dir():
        base = '/tmp'
    with tempfile.TemporaryDirectory(prefix='ds-', dir=base) as folder:
        root = Path(folder)
        require(len(os.fsencode(root/'claim.sock'))<=103, '请缩短系统临时目录路径后重试')
        yield root


@contextmanager
def node(binary, root):
    data = root/'data'
    data.mkdir(mode=0o700)
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        port = sock.getsockname()[1]
    client = Client(port, cookie=data/'xctest2/.cookie',genesis=GENESIS,timeout=120)
    cmd = [str(Path(binary).resolve(strict=True)), '-xctest2', '-datadir='+str(data),
           '-listen=0','-connect=0','-discover=0','-dnsseed=0','-listenonion=0','-txindex=1',
           '-acceptnonstdtxn=0','-server=1','-rpcbind=127.0.0.1','-rpcport='+str(port),
           '-printtoconsole=0','-dbcache=32','-par=2']
    proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL)
    try:
        for _ in range(450):
            require(proc.poll() is None, 'RC2 节点启动失败')
            try:
                client.rules()
                break
            except RPCError as e:
                if e.code != -28:
                    raise
            except OSError:
                pass
            time.sleep(.1)
        else:
            raise RuntimeError('节点启动超时')
        client.call('setnetworkactive',False)
        require(client.call('getblockcount')==0 and client.call('getnetworkinfo')['connections']==0,'需要全新隔离节点')
        yield client
    finally:
        if proc.poll() is None:
            try:
                client.call('stop')
            except (OSError,RPCError):
                proc.terminate()
            proc.wait(timeout=60)


class Sandbox:
    def __init__(self, client, root):
        self.client, self.root = client, root
        self.key, self.source = Key.generate(), 0
        self.policy=Policy(maximum=49*COIN)
        self.mine(101)
        wallets=[self.wallet(name) for name in ('测试卖家','测试买家','第二位买家')]
        self.chain=Chain(client,root/'chain.db',[w.account for w in wallets])
        self.wallets={}
        for w in wallets:
            did=register(self.chain,w,self.policy.fee)
            self.mine()
            self.chain.sync()
            self.wallets[did]=w

    def mine(self,n=1):
        blocks=self.client.call('generatetoaddress',n,address(self.key.pubkey,'xctest2'))
        require(len(blocks)==n,'测试出块失败')

    def wallet(self,name):
        keys=[Key.generate() for _ in range(3)]
        account=Account.public(*(k.pubkey for k in keys))
        def prepare(value, purpose, note=None):
            self.source+=1
            rpc=self.client.call
            prev=rpc('getblock',rpc('getblockhash',self.source),1)['tx'][0]
            change=p2pqh(self.key.pubkey)
            reward=Coin(prev,0,TxOutput(50*COIN,change))
            script=p2pqh(keys[0].pubkey) if purpose=='registration' else account.lock
            outputs=[TxOutput(value,script),TxOutput(reward.value-value-self.policy.fee,change)]
            if note:
                outputs.append(TxOutput(0,note.script))
            tx=fund(reward,self.key,outputs,self.policy.fee)
            self.client.broadcast(tx)
            self.mine()
            return Coin.at(tx)
        return Wallet(name,account,keys[0],prepare,supports_data=True)

    @contextmanager
    def market(self):
        path=self.root/'claim.sock'
        accounts=[[k.hex() for k in w.account.keys] for w in self.wallets.values()]
        cmd=[sys.executable,'-B',str(Path(__file__).with_name('claimant.py')),str(self.root),
             str(self.client.port),json.dumps(accounts)]
        self.worker=subprocess.Popen(cmd,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL)
        try:
            for _ in range(200):
                require(self.worker.poll() is None, '独立领款服务启动失败')
                if path.exists():
                    break
                time.sleep(.05)
            key=bytes.fromhex(request(path)['pubkey'])
            yield Market(self.chain,self.wallets,key,lambda **m:request(path,**m),self.policy)
        finally:
            if self.worker.poll() is None:
                self.worker.terminate()
            self.worker.wait(timeout=10)
            self.chain.close()

    def confirm(self, result, action):
        if result.get('status') not in ('pending','refundPending'):
            return result
        self.mine()
        self.chain.sync()
        if action=='lock':
            self.mine(5)
            # 独立运营进程自行查链并领取。这里仅模拟约定的测试出块方。
            for _ in range(50):
                if self.client.call('getrawmempool'):
                    self.mine()
                    break
                time.sleep(.1)
            self.chain.sync()
            lock=result['txId']
            receipt=self.chain.settlement(lock)
            if receipt and receipt['status']=='claimed':
                return dict(status='confirmed',txId=receipt['txId'],lockTxId=lock)
            if self.chain.index.payments.get(lock)=='locked':
                result['status']='locked'
        elif self.chain.tx(result['txId']):
            result['status']='refunded' if action=='refund' else 'confirmed'
        return result
