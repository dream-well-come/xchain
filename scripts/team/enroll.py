"""One-time, bounded preparation for the existing WEB3AI dedicated test grant."""
import os,sys,time,secrets,json
from pathlib import Path
from keys import private,accounts,read,write,HOME,ROOT,Signer,ROLES
from remote import Remote,ANCHOR,CHECKPOINT
from xchain import address,p2pqh,Transaction,TxOutput
from xchain.protocol import Coin,fund
from market import register
from chain import Chain
from terms import require
from team_funds import Funds
SOURCE=('bfe4fd492ead41a3bb83391f9b211eb210dedc359307d76f7759345d1985cc4a',12)
ORIGIN='xctesttwo:ydx8j42v5rly90rlycngxl9g8vq4g6zrh5fy3euf84nwttu4ya8f5wq56fpmp'
def out(*a):print(*a,flush=True)
def delay(cl,txids):
    while True:
        cl.sync()
        if all(cl.tx(k) for k in txids):break
        time.sleep(8)
    out('confirmed',cl.height,txids)
def main():
    if sys.argv[1:]!=['--team-test-grant'] or not __debug__:raise SystemExit('Explicit xctest2 QA grant required')
    private()
    client=Remote()
    head=client.rules()
    require(client.call('getblockhash',102)==CHECKPOINT and client.call('getblockhash',2073)==ANCHOR,'团队链不匹配')
    out('team verified',head['next_height']-1)
    roles=accounts(True)
    op=Signer('claimant',True)
    if not (HOME/'operator.json').exists():write('operator.json',op.pubkey.hex())
    require(read('operator.json')==op.pubkey.hex(),'运营签名器不匹配')
    if not (HOME/'access.json').exists():write('access.json',{k:secrets.token_urlsafe(32) for k in roles})
    outs=[]
    for role,value in [('seller',400000),('buyer',2500000),('refund',1500000)]:
        w=roles[role]
        outs.extend([TxOutput(150000,p2pqh(w.signer.pubkey)),TxOutput(value,p2pqh(w.signer.pubkey))])
        if role!='refund':outs.append(TxOutput(50000,w.account.lock))
    require(sum(x.amount for x in outs)==4950000 and len(outs)==8,'预算不匹配')
    from xchain import address_script
    prev=TxOutput(9994850000,address_script(ORIGIN))
    outs.append(TxOutput(9989850000,prev.script))
    if not (HOME/'grant.json').is_file():
        require(client.get_output(*SOURCE)==client.get_output(*SOURCE,include_mempool=False)==prev,'原专用测试输出不再可用')
        sys.path.insert(0,str(ROOT.parent/'community-release-V1.1.5/team-live'))
        from testwallet import local
        signer=local()
        require(address(signer.pubkey)==ORIGIN,'原地址不匹配')
        tx=fund(Coin(*SOURCE,prev),signer,outs,50000)
        del signer
        require(client.preflight(tx)['allowed'] is True,'节点拒绝')
        write('grant.json',dict(raw=tx.serialize().hex(),txId=tx.txid))
    tx=Transaction.parse(bytes.fromhex(read('grant.json')['raw']))
    require(tx.txid==read('grant.json')['txId'] and tx.outputs==tuple(outs) and len(tx.inputs)==1
            and (tx.inputs[0].txid,tx.inputs[0].vout)==SOURCE and tx.fee([prev])==50000,'拨付不一致')
    if client.get_output(*SOURCE)==prev:
        require(client.get_output(*SOURCE,include_mempool=False)==prev,'待核账')
        out('submitted fixed test allocation',client.broadcast(tx))
    out('original change',tx.outputs[-1].amount,'dedicated accounts + network costs',5000000)
    chain=Chain(client,HOME/'chain.db',[w.account for w in roles.values()])
    delay(chain,[tx.txid])
    require(chain.tx(tx.txid)==tx,'链上拨付不一致')
    ids={}
    for role,w in roles.items():
        Funds(chain,w)
        ids[role]=register(chain,w,50000)
        out('register',role,ids[role])
    delay(chain,list(ids.values()))
    for role,did in ids.items():
        require(chain.index.identities[did].account==roles[role].account,'登记失败')
    if not (HOME/'identities.json').exists():write('identities.json',ids)
    require(read('identities.json')==ids,'原身份不匹配')
    out('READY',chain.height)
    chain.close();client.close()
if __name__=='__main__':main()
