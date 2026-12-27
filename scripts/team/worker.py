"""Server-local follower job. No private keys, browser requests, inbound API or block production."""
import sys,os,subprocess,time,json,re
from pathlib import Path
from decimal import Decimal
ROOT=Path(__file__).resolve().parent
os.chdir(ROOT);os.umask(0o077)
sys.path.insert(0,str(ROOT))
os.environ['XCHAIN_OPENSSL_LIB']=str(ROOT/'libcrypto.so.3')
from xchain import Client,Transaction,RPCError
from xchain.team import TeamReader,GENESIS,CHECKPOINT
COOKIE=ROOT/'data/xctest2/.cookie'
PORT=42832
client=Client(PORT,cookie=COOKIE,genesis=GENESIS,timeout=60)
reader=TeamReader(PORT,cookie=COOKIE,peer_port=24680)
ANCHOR='59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6'
def status():
    rules=reader.rules()
    if rules['next_height']<=2073 or reader.call('getblockhash',2073)!=ANCHOR: raise ValueError('anchor mismatch')
    return rules
def start():
    import fcntl
    lock=open('start.lock','a')
    fcntl.flock(lock,fcntl.LOCK_EX)
    try:client.rules()
    except (OSError, RPCError):
        seed=ROOT/'peer'
        seed.write_text('127.0.0.1:24680\n')
        with open('startup.log','ab') as log:
            p=subprocess.Popen([sys.executable,'-IB','testnet/testnet.py','start','--bin',str(ROOT),'--data',str(ROOT/'data'),
            '--port','42831','--rpc',str(PORT),'--seeds',str(seed)],start_new_session=True,stdin=subprocess.DEVNULL,stdout=log,stderr=log)
        for i in range(150):
            if p.poll()!=None:raise RuntimeError('startup failed: '+Path('startup.log').read_text()[-420:])
            try:client.rules();break
            except (OSError,RPCError):time.sleep(.25)
    print('follower ready, one outbound team peer configured')
def info():
    i=client.call('getblockchaininfo')
    print(json.dumps(dict(blocks=i['blocks'],headers=i['headers'],peers=[(p['addr'],p['startingheight']) for p in client.call('getpeerinfo')])))
    rules=status()
    h=rules['next_height']-1
    print(json.dumps(dict(height=h,tip=rules['tip'],network=rules['network'],checkpoints=[102,2073],verified=client.call('verifychain',4,10),secondsLast10=client.call('getblock',rules['tip'],1)['time']-client.call('getblock',client.call('getblockhash',h-10),1)['time'])))
    out=client.get_output('bfe4fd492ead41a3bb83391f9b211eb210dedc359307d76f7759345d1985cc4a',12)
    print('Previous dedicated test change',out.amount if out else 'spent')
if __name__=='__main__':
    if sys.argv[1]=='start':start()
    if sys.argv[1]=='status':info()

def response(task):
    """Fixed application operations only. Reject work when the pinned peer is unavailable."""
    op,a=task['op'],task.get('arg')
    if op=='health':return status()
    if op=='head':return client.call('getbestblockhash')
    if op=='hash' and type(a)==int and 0<=a<2**31:return client.call('getblockhash',a)
    if op=='rates':
        return [client.call('getnetworkinfo')['relayfee'],client.call('getmempoolinfo')['mempoolminfee']]
    if op=='pool':
        if a is not True:return client.call('getrawmempool')
        return {k:dict(time=v.get('time')) for k,v in client.call('getrawmempool',True).items()}
    if op=='blocks' and 0<len(a)<=256 and all(type(i)==int and i>0 for i in a):
        return [dict(**{k:v for k,v in b.items() if k!='transactions'},transactions=[t.serialize().hex() for t in b['transactions']]) for b in client.get_blocks(a)]
    if op in ('utxo','entries','metadata') and len(a)<=256:
        if op=='utxo':
            if not all(re.fullmatch('[0-9a-f]{64}',t) and type(n)==int and 0<=n<2**32 and type(m)==bool for t,n,m in a): raise ValueError()
            return client._read_many('gettxout',a)
        if not all(re.fullmatch('[0-9a-f]{64}',t) for t in a):raise ValueError()
        if op=='entries':return client._read_many('getrawtransaction',[(t,False) for t in a])
        return client._read_many('getblock',[(t,1) for t in a])
    if op in ('check','submit') and isinstance(a,str) and 0<len(a)<=200000:
        status()
        tx=Transaction.parse(bytes.fromhex(a))
        if tx.serialize().hex()!=a:raise ValueError('non-canonical')
        return client.preflight(tx) if op=='check' else client.broadcast(tx)
    raise ValueError('unknown operation')
def encode(x):
    if isinstance(x,Decimal):return {'decimalAmount':str(x)}
    raise TypeError()
def run():
    for line in sys.stdin.buffer:
        try:
            if len(line)>300000:raise ValueError()
            q=json.loads(line)
            data=dict(id=q['id'],result=response(q))
            print(json.dumps(data,default=encode,separators=(',',':')))
        except Exception as e:
            print(json.dumps(dict(failure=type(e).__name__,code=getattr(e,'code',None))))
if __name__=='__main__' and sys.argv[1]=='run':run()
