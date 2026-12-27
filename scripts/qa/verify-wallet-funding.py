"""Independent SDK and offline-node oracle for MV3 community funding."""
from pathlib import Path
import sys, json
from dataclasses import replace
from contextlib import ExitStack
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/'market/community/rc2'))
from sandbox import Sandbox, node, temporary_root
from claimant import Operator
from custody import seal
from market import Market
from team_funds import Funds
from xchain import Key, sha256, address, CScript, address_script, Transaction, TxOutput, verify, script_address
from xchain.protocol import Record
from xchain.team import GENESIS, CHECKPOINT
from xchain.transaction import FINAL


def run():
    with temporary_root() as tmp, node(ROOT/'.runtime/node/src/bitcoind',tmp) as rpc:
        box=Sandbox(rpc,tmp)
        with ExitStack() as stack:
            stack.callback(box.chain.close)
            operator=Operator(box.chain,Key.generate(),tmp/'qa-claim.db')
            stack.callback(operator.vault.close)
            market=Market(box.chain,box.wallets,operator.signer.pubkey,operator.hold)
            market.team_funds={d:Funds(box.chain,w) for d,w in box.wallets.items()}
            seller,buyer,_=box.wallets
            source=market.team_funds[buyer]
            destination=market.team_funds[seller]
            for line in sys.stdin:
                msg=json.loads(line)
                assert not rpc.call('getnetworkinfo')['networkactive']
                if msg['op']=='setup':
                    sender=msg['sender']
                    account=source.account
                    target=script_address(account.redeem)
                    assert address_script(target)==account.lock
                    hashes=rpc.call('generatetoaddress',5,sender)
                    box.mine(99)
                    box.chain.sync()
                    sale=dict(seller=seller,fingerprint='stream-v1:'+'02'*32,
                              mode='bundle',delivery='key',license='use')
                    price='15000000000'
                    listing=dict(type='list',price=price,title='临时样本',level='processed',
                                 summary='本地隔离验收',tags=[],**sale)
                    lid=market.submit(seller,listing,{})['listingId']
                    oid=market.submit(buyer,dict(sale,type='buy',listingId=lid,buyer=buyer,amount=price),
                                      dict(maxTotal=str(int(price)+150000)))['orderId']
                    secret=bytes(range(32))
                    fields=dict(digest='03'*32,secretHash=sha256(secret).hex(),factorHash='04'*32,packageHash='05'*32)
                    def act(actor,action,**info):
                        return market.transfer(actor,dict(actor=actor,action=action,tradeId=oid,**info))
                    custody=act(seller,'custodyKey')['custodyKey']
                    act(seller,'seal',envelope=seal(custody,oid,fields,secret),**fields)
                    assert act(buyer,'verify',**fields)['verified']
                    proposal=act(buyer,'extensionQuote',**fields)['proposal']
                    assert proposal['marketAddress']==target and proposal['price']==price and proposal['orderId']==oid
                    coins=[]
                    for block in hashes:
                        tid=rpc.call('getblock',block,1)['tx'][0]
                        prev=rpc.get_output(tid,0)
                        assert prev.script==address_script(sender) and prev.amount==5000000000
                        coins.append(dict(txid=tid,vout=0,script=prev.script.hex(),amount=prev.amount))
                    # Public anchors are explicit fixtures, never used in production.
                    snapshot=dict(address=sender,network='xctest2',genesis=GENESIS,checkpoint=CHECKPOINT,
                        teamAnchor='59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6',
                        tip=rpc.call('getbestblockhash'),height=2073+rpc.call('getblockcount'),
                        available=sum(c['amount'] for c in coins),pending=0,immature=0,feePerKb=1000,dust=3829,
                        utxos=coins,history=[])
                    recipient=address(Key.generate().pubkey)
                    print(json.dumps(dict(snapshot=snapshot,target=target,proposal=proposal,recipient=recipient)),flush=True)
                elif msg['op']=='ordinary':
                    # Simulate a lost handoff. The signed order hasn't been
                    # sent to the market or the node, so all five coins appear
                    # spendable to a network-only query.
                    held=Transaction.parse(bytes.fromhex(msg['funding']))
                    plain=Transaction.parse(bytes.fromhex(msg['ordinary']))
                    assert len(held.inputs)==4 and len(plain.inputs)==1
                    points={(i.txid,i.vout) for i in held.inputs}
                    assert (plain.inputs[0].txid,plain.inputs[0].vout) not in points
                    assert plain.outputs[0]==TxOutput(1000000,address_script(recipient))
                    assert rpc.preflight(plain)['allowed'] and not rpc.call('getrawmempool')
                    print(json.dumps(dict(txId=plain.txid)),flush=True)
                else:
                    assert msg['op']=='verify'
                    result=msg['result']
                    assert sorted(result)==['raw','txId']
                    raw=bytes.fromhex(result['raw'])
                    tx=Transaction.parse(raw)
                    assert tx.serialize()==raw and tx.txid==result['txId'] and tx.version==2 and not tx.locktime and not tx.expiry
                    assert len(tx.inputs)==4
                    amount=int(price)+100000
                    unused,=[c for c in snapshot['utxos'] if all(i.txid!=c['txid'] for i in tx.inputs)]
                    change=snapshot['available']-unused['amount']-amount-50000
                    assert tx.outputs==(TxOutput(amount,account.lock),TxOutput(change,address_script(sender)),
                        TxOutput(0,Record.data_hash(bytes.fromhex(proposal['termsHash'])).script))
                    changed=replace(tx,outputs=(replace(tx.outputs[0],amount=amount+1),*tx.outputs[1:]))
                    prevs=[]
                    for i,item in enumerate(tx.inputs):
                        assert item.sequence==FINAL
                        prev=rpc.get_output(item.txid,item.vout)
                        assert prev.script==address_script(sender)
                        prevs.append(prev)
                        sig,pub=item.script[3:2424],item.script[2427:]
                        assert item.script==CScript([sig,pub]) and address(pub)==sender
                        assert verify(pub,tx.sighash(i,prev),sig,'xctest2')
                        assert not verify(pub,changed.sighash(i,prev),sig,'xctest2')
                    assert tx.fee(prevs)==50000
                    assert rpc.preflight(tx)['allowed'] and not rpc.call('getrawmempool')
                    # Only the extension signs the funding transaction. The market
                    # checks it, records it and broadcasts it at most once.
                    with patch.object(source.wallet.signer,'sign',side_effect=AssertionError):
                        receipt=act(buyer,'extensionFund',**fields,**result)
                        assert receipt==dict(status='fundingPending',txId=tx.txid)
                        assert act(buyer,'extensionFund',**fields,**result)==receipt
                        assert act(buyer,'lock',**fields)==receipt
                    assert rpc.call('getrawmempool')==[tx.txid]
                    assert rpc.call('getrawtransaction',tx.txid,False)==result['raw']
                    box.mine()
                    assert rpc.get_output(tx.txid,0)==tx.outputs[0] and rpc.get_output(tx.txid,1)==tx.outputs[1]
                    assert source.summary(buyer)['reserved']==str(amount)
                    height=rpc.call('getblockcount')
                    lock=act(buyer,'lock',**fields)
                    box.mine(6)
                    operator.tick()
                    box.mine()
                    assert destination.summary(seller)['market']==price
                    assert box.chain.tx(lock['txId']).inputs[0].txid==tx.txid
                    assert source.summary(buyer)['available']=='0'
                    assert act(buyer,'open')['secret']==secret.hex()
                    assert act(buyer,'accept',digest=fields['digest'])['delivered']
                    assert rpc.get_output(tx.txid,1).amount+unused['amount']+int(price)+3*50000==snapshot['available']
                    assert rpc.call('verifychain',4,0) and not rpc.call('getrawmempool')
                    print(json.dumps(dict(height=height,settled=rpc.call('getblockcount'),
                        size=len(raw),change=change,unused=unused,tip=rpc.call('getbestblockhash'))),flush=True)


if __name__=='__main__':
    if not __debug__: raise SystemExit('Assertions required')
    run()
