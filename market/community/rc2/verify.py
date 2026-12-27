"""在新建的隔离链验证订单、期限、独立领款、撤块和恢复。与浏览器测试分开运行。"""
import json
import os
import sys
import time
from secrets import token_bytes
from unittest.mock import patch

from xchain import Key, TxOutput, p2pqh, sha256, verify
from xchain.protocol import Record
from xchain.protocol.guard import IdentityClient
from custody import seal
from chain import Chain
from market import Market
from sandbox import Sandbox, node, temporary_root
from terms import Policy, canonical, commitment


def reject(fn,*args,**kwargs):
    try:
        fn(*args,**kwargs)
    except ValueError:
        return
    raise AssertionError('应拒绝此操作')


def external_listing(demo,m,sale):
    did=sale['seller']
    w=m.wallets[did]
    c=demo.chain
    rpc=demo.client.call
    assert not rpc('getnetworkinfo')['networkactive'] and not rpc('getpeerinfo')
    # 独立客户端直接调用 SDK，不经过社区的 submit / rc_sent。
    record=dict(sale,type='list',price='1000000',level='processed',summary='外部挂单',tags=['经验'])
    coin=w.fund(m.policy.fee,'publish')
    c.sync()
    body=canonical(dict(schema='community/1',record=record))
    tx=IdentityClient(demo.client,c.index).publish(
        did,c.index.identities[did].credential,coin,w.signer,Record.data(body),m.policy.fee)
    demo.client.broadcast(tx)
    with patch.object(demo.client,'broadcast',side_effect=AssertionError('导入不能广播')):
        reject(m.import_record,did,tx.txid,record,{})
        demo.mine()
        head=rpc('getbestblockhash')
        reject(m.import_record,did,tx.txid,dict(record,price='2000000'),{})
        for _ in range(2):
            assert m.import_record(did,tx.txid,record,{})==dict(status='confirmed',txId=tx.txid)
        assert not rpc('getrawmempool')
        rpc('invalidateblock',head)
        assert not any(l['id']==tx.txid for l in m.snapshot(did)['listings'])
        reject(m.import_record,did,tx.txid,record,{})
        rpc('reconsiderblock',head)
        assert any(l['id']==tx.txid and l['active'] for l in m.snapshot(did)['listings'])
    print('external DATA import, replay protection and rollback OK',tx.txid)
    return tx.txid


def signed_listing(demo,m,s,b,sale):
    rpc=demo.client.call
    before=rpc('getbestblockhash')
    record=dict(sale,type='list',price='1000000',level='processed',summary='原始说明',tags=['经验'])
    def post(**changes):
        receipt=m.submit(s,dict(record,**changes),{})
        assert receipt['status']=='saved' and 'txId' not in receipt
        return receipt['listingId']
    with patch.object(demo.client,'broadcast',side_effect=AssertionError('链下挂单不能广播')), \
         patch.object(m.wallets[s],'fund',side_effect=AssertionError('链下挂单不能备款')):
        reject(m.submit,s,dict(record,price='78'),{})
        temporary=post(fingerprint='dataset-v1:'+sha256(b'withdraw').hex())
        withdrawal=dict(type='withdraw',seller=s,listingId=temporary)
        reject(m.submit,b,withdrawal,{})
        assert m.submit(s,withdrawal,{})['status']=='withdrawn'
        assert not any(l['id']==temporary and l['active'] for l in m.snapshot(b)['listings'])
        listing=post()
        posted=next(l for l in m.snapshot(b)['listings'] if l['id']==listing)
        assert posted['active'] and posted['offchain']
        revised=post(replaces=listing,summary='修订说明')
        latest,=[l for l in m.snapshot(b)['listings'] if l['active']]
        assert revised!=listing and latest['id']==revised and latest['replaces']==listing
        assert latest['publishedAt']==posted['publishedAt'] and latest['summary']=='修订说明'
        reject(m.submit,b,dict(sale,type='buy',listingId=listing,buyer=b,amount=record['price']),{})
        reject(m.submit,s,dict(record,replaces=listing,price='1300000'),{})
        assert not m.snapshot(s)['pendingRecords']
        assert rpc('getbestblockhash')==before and not rpc('getrawmempool')
    print('off-chain publication, withdrawal, revision and stale offer rejection OK')
    return revised


def check_anchor(c,t):
    # 两单都是原件交付，订单正文就是卖家签字内容。沿真实锁款输入回查存证。
    row=c.db.execute('SELECT body,signature FROM orders WHERE id=?',(t['id'],)).fetchone()
    order=json.loads(row['body'])
    assert order['delivery']=='key' and order['listingId']==t['listingId']
    digest=commitment('order',order)
    assert verify(bytes.fromhex(order['sellerKey']),digest,bytes.fromhex(row['signature']))
    assert t['termsHash']==digest.hex()
    source,=c.tx(t['lockTxId']).inputs
    assert t['termsTxId']==source.txid
    funding=c.tx(source.txid)
    assert funding.outputs[source.vout]==TxOutput(1100000,bytes.fromhex(order['payerLock']))
    assert funding.outputs[-1]==TxOutput(0,Record.data_hash(digest).script)
    if order['separateFunding']:
        prev,=funding.inputs
        value=c.tx(prev.txid).outputs[prev.vout].amount
        assert value==1150000 and value-sum(o.amount for o in funding.outputs)==50000


def exercise(demo,m):
    s,b,*_=m.wallets
    c=demo.chain
    rpc=demo.client.call
    sale=dict(seller=s,fingerprint='dataset-v1:'+sha256(b'test').hex(),title='test',
              mode='bundle',license='use',delivery='key')
    m.policy=Policy(commission=100000,recipient=p2pqh(Key.generate().pubkey))
    revised=signed_listing(demo,m,s,b,sale)
    imported=external_listing(demo,m,sale)
    send=lambda did,op,**fields:m.transfer(did,dict(actor=did,tradeId=oid,action=op,**fields))
    state=lambda:m.snapshot(b)['trades'][0]
    for refund in [False,True]:
        buy=dict(sale,type='buy',listingId=imported if refund else revised,buyer=b,amount='1000000')
        # 退款单使用原两参数钱包，买家另付一笔自转存证费。
        wallet=m.wallets[b]
        wallet.supports_data=not refund
        total=1150000 if refund else 1100000
        assert m.snapshot(b)['chain']['fundingFee']==str(total-1100000)
        reject(m.submit,b,buy,dict(maxTotal=str(total-1)))
        oid=m.submit(b,buy,dict(maxTotal=str(total)))['orderId']
        assert state()['fundingFee']==str(total-1100000)
        reject(m.submit,b,buy,{})
        reject(m.submit,s,dict(type='withdraw',seller=s,listingId=buy['listingId']),{})
        secret=token_bytes(32)
        fields=dict(secretHash=sha256(secret).hex(),digest=token_bytes(32).hex(),
                    factorHash=token_bytes(32).hex(),packageHash=token_bytes(32).hex())
        reject(send,b,'lock',**fields)
        key=send(s,'custodyKey')['custodyKey']
        send(s,'seal',envelope=seal(key,oid,fields,secret),**fields)
        reject(send,b,'verify',**dict(fields,digest='00'*32))
        send(b,'verify',**fields)
        if refund:
            demo.worker.terminate()
            demo.worker.wait(timeout=10)
            with patch.object(wallet,'fund',wraps=wallet.fund) as fund:
                pending=send(b,'lock',**fields)
                assert pending['status']=='fundingPending' and rpc('getrawmempool')==[pending['txId']]
                waiting=state()
                assert waiting['status']=='ordered' and waiting['termsTxId']==pending['txId']
                assert 'lockTxId' not in waiting and send(b,'lock',**fields)==pending
                demo.mine()
                assert send(b,'lock',**fields)['status']=='pending'
                fund.assert_called_once_with(1150000,'lock')
        else:
            assert send(b,'lock',**fields)['status']=='pending'
        reject(send,b,'lock',**fields)
        demo.mine()
        t=state()
        assert t['status']=='locked' and 'txId' not in t
        check_anchor(c,t)
        if not refund:
            # 仅在禁用联网的临时节点，模拟原锁撤块并离池。重签仍用原资金。
            assert not rpc('getnetworkinfo')['networkactive'] and not rpc('getpeerinfo')
            source=c.funding(oid)
            rpc('invalidateblock',t['lockBlockHash'])
            if t['lockTxId'] in rpc('getrawmempool'):
                assert rpc('prioritisetransaction',t['lockTxId'],0,-1000000)
            demo.mine()
            assert state()['status']=='expired'
            send(b,'lock',**fields)
            demo.mine()
            retry=state()
            assert retry['status']=='locked' and retry['lockTxId']!=t['lockTxId'] and c.funding(oid)==source
            t=retry
            check_anchor(c,t)
            print('detached lock recovery OK, reused original funding and terms commitment')
        reject(send,b,'open')
        reject(send,b,'refund')
        h=t['lockHeight']
        lock=t['lockTxId']
        assert c.tx(lock).outputs[0].amount==1050000
        if refund:
            demo.mine(35)
            reject(send,b,'refund')
            demo.mine()
            assert state()['status']=='refundable'
            send(b,'refund')
            assert state()['status']=='refundPending'
            demo.mine()
            t=state()
            assert t['height']==h+37 and t['status']=='refunded' and not t['delivered']
            tx=c.tx(t['txId'])
            assert len(tx.outputs)==1 and tx.outputs[0].amount==1000000
            assert tx.outputs[0].script==m.wallets[b].account.lock
            reject(send,b,'open')
        else:
            demo.mine(4)
            assert not rpc('getrawmempool')
            demo.mine()
            for _ in range(100):
                if rpc('getrawmempool'):
                    break
                time.sleep(.1)
            assert state()['status']=='claimPending'
            reject(send,b,'open')
            demo.mine()
            t=state()
            assert t['status']=='confirmed' and t['height']==h+6 and not t['delivered']
            assert [o.amount for o in c.tx(t['txId']).outputs]==[900000,100000,0]
            assert send(b,'open')['secret']==secret.hex()
            review=dict(type='review',tradeId=oid,author=b,score=5,text='通过')
            reject(m.submit,b,review,{})
            send(b,'accept',digest=fields['digest'])
            m.submit(b,review,{})
            demo.mine()
            rid=m.snapshot(s)['reviews'][0]['id']
            m.submit(s,dict(type='reply',reviewId=rid,author=s,text='已确认'),{})
            demo.mine()
            assert m.snapshot(b)['reviews'][0]['reply']=='已确认'
            # 另一个进程等效地重开索引，仅恢复钱包公开描述和原签名器。
            replay=Chain(demo.client,demo.root/'chain.db',c.accounts)
            try:
                restored=Market(replay,m.wallets,m.operator,m.hold,m.policy)
                assert restored.snapshot(b)['trades'][0]['txId']==t['txId']
            finally:
                replay.close()
            rpc('invalidateblock',t['blockHash'])
            rolled=state()
            # 节点可能将被撤销的领取重新放回交易池。两种状态均不得算结清或开放评价。
            in_pool=rolled.get('pendingTxId') in rpc('getrawmempool')
            print('claim rollback',rolled['status'],'in pool',in_pool,'delivered',rolled['delivered'])
            assert rolled['status']==('claimPending' if in_pool else 'detached')
            assert 'txId' not in rolled and rolled['delivered'] and not m.snapshot(b)['reviews']
            reject(send,b,'open')
            reject(send,b,'lock',**fields)
            reject(m.submit,b,review,{})
            rpc('reconsiderblock',t['blockHash'])
            assert m.snapshot(b)['reviews'][0]['reply']=='已确认'
        check_anchor(c,t)
        print(json.dumps(dict(lock=h,settled=t['height'],status=t['status'],lockTxId=lock,txId=t['txId'],
                              termsTxId=t['termsTxId'],termsHash=t['termsHash'])))
    assert rpc('verifychain',4,0) and not rpc('getrawmempool') and not rpc('getnetworkinfo')['connections']
    print('verifychain OK',c.height,'blocks, isolated')


if __name__=='__main__':
    if not __debug__:
        raise RuntimeError('请开启断言')
    os.umask(0o077)
    with temporary_root() as root:
        with node(sys.argv[1],root) as client:
            demo=Sandbox(client,root)
            with demo.market() as market:
                exercise(demo,market)
