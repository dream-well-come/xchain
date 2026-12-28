"""Application sessions to the team SDK job. No remote RPC credentials or local TCP forwarding."""
import json,os,subprocess,threading,select,time
from contextlib import suppress
from decimal import Decimal, DecimalException
from pathlib import Path
from xchain import Client, Transaction, RPCError
from xchain.team import GENESIS,CHECKPOINT
from xchain.network import check_rules
ANCHOR='59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6'
MAX_REPLY = 64 * 1024 * 1024
OFFLINE = '团队连接中断，请重新核对原交易'

def worker(action):
    # The local follower does not need the deployment or SSH tooling.
    from deploy import worker as command
    return command(action)

def decode(d):
    return Decimal(d['decimalAmount']) if set(d)=={'decimalAmount'} else d


def _remaining(deadline):
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise TimeoutError('team worker')
    return seconds


def _exchange(proc, payload, deadline):
    """One outstanding request. Neither a blocked pipe nor a partial line resets the deadline."""
    outgoing, incoming = proc.stdin.fileno(), proc.stdout.fileno()
    pending = memoryview(payload)
    while pending:
        if not select.select([], [outgoing], [], _remaining(deadline))[1]:
            raise TimeoutError('team worker')
        try:
            size = os.write(outgoing, pending)
        except BlockingIOError:
            continue
        if not size:
            raise BrokenPipeError()
        pending = pending[size:]
    reply = bytearray()
    while len(reply) < MAX_REPLY:
        if not select.select([incoming], [], [], _remaining(deadline))[0]:
            raise TimeoutError('team worker')
        try:
            chunk = os.read(incoming, min(65536, MAX_REPLY - len(reply)))
        except BlockingIOError:
            continue
        if not chunk:
            raise EOFError()
        reply.extend(chunk)
        if b'\n' in chunk:
            if chunk.find(b'\n') != len(chunk)-1:
                raise ValueError('unexpected worker output')
            data = json.loads(reply, object_hook=decode)
            _remaining(deadline)
            return data
    raise ValueError('worker reply too large')


class Remote(Client):
    job_timeout = 80.0

    def __init__(self):
        super().__init__(1,cookie=Path('/dev/null'),genesis=GENESIS)
        self.proc=None
        self.lock=threading.Lock()

    def _disconnect(self):
        """Caller holds the lock. Never retain the old stream after an uncertain response."""
        proc, self.proc = self.proc, None
        if proc is None:
            return
        for pipe in (proc.stdin, proc.stdout):
            with suppress(OSError):
                pipe.close()
        if proc.poll() is None:
            with suppress(OSError):
                proc.terminate()
            try:
                proc.wait(timeout=0.25)
            except subprocess.TimeoutExpired:
                with suppress(OSError, subprocess.TimeoutExpired):
                    proc.kill()
                    proc.wait(timeout=0.25)

    def close(self):
        with self.lock:
            self._disconnect()

    def job(self,op,arg=None):
        deadline = time.monotonic() + self.job_timeout
        if not self.lock.acquire(timeout=self.job_timeout):
            raise ConnectionError(OFFLINE)
        try:
            number=next(self._ids)
            payload=json.dumps(dict(op=op,arg=arg,id=number)).encode()+b'\n'
            try:
                _remaining(deadline)
                if not self.proc or self.proc.poll() is not None:
                    self._disconnect()
                    command=worker('run')
                    _remaining(deadline)
                    self.proc=subprocess.Popen(command,stdin=subprocess.PIPE,stdout=subprocess.PIPE,bufsize=0)
                    for pipe in (self.proc.stdin,self.proc.stdout):
                        os.set_blocking(pipe.fileno(), False)
                data=_exchange(self.proc,payload,deadline)
                if not isinstance(data,dict):
                    raise ValueError('worker response')
                # The pinned worker sends a complete RPC failure as {failure,code}.
                if set(data)=={'failure','code'} and isinstance(data['failure'],str):
                    raise RPCError(data['code'] or 'team',data['failure'])
                if set(data)!={'id','result'} or type(data['id']) is not int or data['id']!=number:
                    raise ValueError('worker correlation')
            except (OSError,EOFError,TypeError,ValueError,DecimalException,RecursionError,subprocess.SubprocessError):
                # No reconnect/replay here. A submit may already be on chain.
                self._disconnect()
                raise ConnectionError(OFFLINE) from None
            return data['result']
        finally:
            self.lock.release()
    def rules(self):
        r=check_rules(self.job('health'),'xctest2')
        if r['genesis']!=GENESIS or r['next_height']<=2073: raise ValueError('wrong network')
        return r
    def call(self,method,*a):
        if method=='getbestblockhash':return self.job('head')
        if method=='getblockhash':return self.job('hash',a[0])
        if method=='getrawmempool':return self.job('pool',bool(a and a[0]))
        if method=='getnetworkinfo':return dict(relayfee=self.job('rates')[0])
        if method=='getmempoolinfo':return dict(mempoolminfee=self.job('rates')[1])
        if method in ('gettxout','getrawtransaction'):return self._read_many(method,[a])[1][0]
        if method=='sendrawtransaction':return self.job('submit',a[0])
        raise ValueError('Unsupported operation')
    def _read_many(self,method,params,view=None):
        if not params:return view,[]
        kind={'gettxout':'utxo','getblock':'metadata','getrawtransaction':'entries'}[method]
        rows=[]
        for start in range(0,len(params),256):
            batch=params[start:start+256]
            fields=batch if kind=='utxo' else [p[0] for p in batch]
            scope,values=self.job(kind,fields)
            scope=tuple(scope)
            if scope[:2]!=('xctest2',GENESIS) or (view and scope!=view) or len(values)!=len(batch):raise RPCError('tip-changed','refresh')
            view=scope;rows.extend(values)
        return view,rows
    def get_blocks(self,heights):
        heights=list(heights)
        if not heights:return ()
        data=self.job('blocks',heights)
        if [b['height'] for b in data]!=heights:raise ValueError('incomplete blocks')
        for b in data:
            b['transactions']=tuple(Transaction.parse(bytes.fromhex(raw)) for raw in b['transactions'])
        return tuple(data)
    def preflight(self,tx):
        result=self.job('check',tx.serialize().hex())
        if result.get('txid')!=tx.txid:raise ValueError('preflight mismatch')
        return result
    def broadcast(self,tx):
        if self.job('submit',tx.serialize().hex())!=tx.txid:raise ValueError('broadcast mismatch')
        return tx.txid
