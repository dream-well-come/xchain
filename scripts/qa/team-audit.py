"""Read-only, independent xctest2 QA receipt audit. No account login or signing."""
import os, sys, json, sqlite3, re, http.client
from collections import Counter
from pathlib import Path
from datetime import datetime, timezone
from contextlib import closing
root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root/'scripts/team'))
from remote import Remote, CHECKPOINT, GENESIS, ANCHOR
from xchain import CScript, Transaction, TxOutput, address_script, p2pqh, sha256, verify
from xchain.protocol import Account, ProtocolIndex, Record


def audit(remote, db, read, partial):
    rules = remote.rules()
    height, tip = rules['next_height']-1, rules['tip']
    assert rules['network']=='xctest2' and rules['genesis']==GENESIS
    assert remote.call('getblockhash',102)==CHECKPOINT and remote.call('getblockhash',2073)==ANCHOR
    journal = read('team-trade-receipt')
    chrome = read('chrome-receipt')
    assert chrome['run']==journal['run'] and journal['mode']=='--team'
    assert partial or (journal.get('completedAt') and chrome.get('completed') and journal['feedback']['confirmed'])
    accounts = {}
    for role, entry in read('profiles').items():
        account = Account(tuple(bytes.fromhex(k) for k in entry['keys']))
        accounts[account.lock] = role+'-market'
        accounts[account.identity_lock] = role+'-credential'
        accounts[address_script(entry['address'])] = role+'-ordinary'
    accounts[address_script(chrome['address'])]='extension'
    assert len(accounts)==10
    ids={'allocation':read('grant')['txId'], 'transfer':read('transfer-receipt')['txId'],
         'to-extension':chrome['topUpId']}
    ids.update({'register-'+k:v for k,v in read('identities').items()})
    orders={**journal['orders'],'chrome':chrome}
    for role,o in orders.items():
        for attr in ['funding','lock','settlement']:
            if o.get(attr) or not partial: ids[role+'-'+attr]=o[attr]
    ids.update({key:journal['feedback'][key+'Id'] for key in ['review','reply']})
    if chrome.get('returnTransfer'):
        ids['to-extension-2']=chrome['returnTransfer']['deposit']
        ids['from-extension']=chrome['returnTransfer']['withdrawal']
    assert len(set(ids.values()))==len(ids)
    assert all(re.fullmatch('[a-f0-9]{64}',v) for v in ids.values())
    rows={k:db.execute('SELECT h,pos,raw FROM rc_txs WHERE id=?',(v,)).fetchone() for k,v in ids.items()}
    assert all(rows.values()),'missing local confirmation'
    # Include the input of the allocation, to check the previous value and the return script.
    allocation=Transaction.parse(rows['allocation'][2])
    assert len(allocation.inputs)==1
    parent=allocation.inputs[0]
    rows['source']=db.execute('SELECT h,pos,raw FROM rc_txs WHERE id=?',(parent.txid,)).fetchone()
    assert rows['source']
    blocks={b['height']:b for b in remote.get_blocks(sorted({r[0] for r in rows.values()}))}
    for h,b in blocks.items():
        assert b['network']=='xctest2' and b['genesis']==GENESIS and b['tip']==tip
        assert db.execute('SELECT hash FROM rc_blocks WHERE h=?',(h,)).fetchone()==(b['block_hash'],)
    coins,spends,txs,results={},set(),{},[]
    for label,(h,pos,raw) in sorted(rows.items(),key=lambda row:row[1][:2]):
        tx=blocks[h]['transactions'][pos]
        assert tx.serialize()==raw and tx.txid==(ids[label] if label!='source' else parent.txid)
        txs[label]=tx
        if label=='source':
            coins[parent.txid,parent.vout]=tx.outputs[parent.vout]
            continue
        keys=[(item.txid,item.vout) for item in tx.inputs]
        assert len(set(keys))==len(keys) and not spends.intersection(keys)
        spends.update(keys)
        fee=tx.fee([coins[k] for k in keys])
        assert fee==({'transfer':3885,'to-extension':3885,'to-extension-2':3885,
                      'from-extension':chrome.get('returnTransfer',{}).get('fee')}.get(label,50000)),label
        if label=='allocation':
            assert tx.outputs[-1].script==coins[keys[0]].script
            assert coins[keys[0]].amount-tx.outputs[-1].amount==5000000
        for n,out in enumerate(tx.outputs):
            if out.amount and (label!='allocation' or n!=len(tx.outputs)-1):
                coins[tx.txid,n]=out
        results.append(dict(action=label,height=h,txId=tx.txid,block=blocks[h]['block_hash'],
                            index=pos,fee=fee,confirmations=height+1-h))
    def paid(label,owner,value):
        first=txs[label].outputs[0]
        assert first.amount==value and accounts[first.script]==owner,label
    paid('transfer','seller-ordinary',100000)
    paid('to-extension','extension',250000)
    if 'from-extension' in txs:
        flow=chrome['returnTransfer']
        paid('to-extension-2','extension',flow['amount']+flow['fee'])
        paid('from-extension','seller-ordinary',flow['amount'])
        assert txs['from-extension'].inputs[0].txid==ids['to-extension-2']
    for role,o in orders.items():
        funding,lock,settle=[role+'-'+k for k in ['funding','lock','settlement']]
        price=int(chrome['price'] if role=='chrome' else journal['price'])
        if funding in txs:
            paid(funding,('refund' if role=='refund' else 'buyer')+'-market',price+100000)
            assert txs[funding].outputs[-1]==TxOutput(0,Record.data_hash(bytes.fromhex(o['termsHash'])).script)
            if role=='chrome':
                assert len(txs[funding].inputs)==1 and txs[funding].inputs[0].txid==ids['to-extension']
        for child,origin in [(lock,funding),(settle,lock)]:
            if child in txs:
                assert len(txs[child].inputs)==1
                i=txs[child].inputs[0]
                assert (i.txid,i.vout)==(ids[origin],0)
        if lock in txs: assert txs[lock].outputs[0].amount==price+50000
        if settle in txs:
            paid(settle,('refund' if role=='refund' else 'seller')+'-market',price)
            gap=rows[settle][0]-rows[lock][0]
            assert (gap>=37 and o['refundCannotOpen']) if role=='refund' else (6<=gap<=36 and o['accepted'])
            assert o['lockHeight']==rows[lock][0] and o['height']==rows[settle][0]
    unspent={key:value for key,value in coins.items() if key not in spends}
    assert remote.get_outputs(unspent,include_mempool=False)==tuple(unspent.values()),'on-chain outputs changed'
    assert remote.call('getbestblockhash')==tip,'tip changed, rerun'
    totals=Counter()
    for out in unspent.values(): totals[accounts.get(out.script,'locked')]+=out.amount
    fees=sum(item['fee'] for item in results)
    credentials=sum(v for k,v in totals.items() if k.endswith('-credential'))
    assert credentials==300000 and sum(totals.values())+fees==5000000
    if not partial:
        assert not totals['locked'] and not totals['extension']
        for role,summary in journal['balanceCheck'].items():
            n=totals[role+'-ordinary']+totals[role+'-market']
            assert n==int(summary['available']) and int(summary['reserved'])==0
    return dict(checkedAt=datetime.now(timezone.utc).isoformat(),network='xctest2',height=height,
        tip=tip,genesis=GENESIS,checkpoints=[102,2073],partial=partial,transactions=results,
        allocation=5000000,fees=fees,credentials=credentials,outputs=dict(totals),
        spendable=sum(totals.values())-credentials-totals['locked'],verified=True)


def replay_r10(db, accounts, payment, scripts):
    """Replay the local snapshot without opening a provider, a signer or a writable Chain."""
    index = ProtocolIndex(complete=True, accounts=accounts, payments=(payment,))
    owned = {}
    checkpoints = {102:CHECKPOINT, 2073:ANCHOR}
    for h, block, parent, count in db.execute('SELECT h,hash,parent,n FROM rc_blocks ORDER BY h'):
        if h == 1:
            assert parent == GENESIS
        if h in checkpoints:
            assert block == checkpoints.pop(h)
        txs = []
        for tid, pos, raw in db.execute('SELECT id,pos,raw FROM rc_txs WHERE h=? ORDER BY pos', (h,)):
            tx = Transaction.parse(raw)
            assert tx.txid == tid and tx.serialize() == raw and pos == len(txs)
            for n,out in enumerate(tx.outputs):
                if out.amount and out.script in scripts:
                    owned[tid,n] = out
            txs.append(tx)
        assert len(txs) == count and count > 0, 'incomplete local block'
        index.connect_block(h,block,txs,parent,network='xctest2')
    assert index.complete and not checkpoints, 'incomplete team history'
    return index, owned


def audit_r10(db, read, local):
    """Check the new four transactions, separately from any previous R9 QA receipts."""
    sys.path.insert(0, str(root/'market/community/rc2'))
    from terms import check_listing, commitment, conditions
    receipt = read('chrome-receipt-r10')
    prior = read('chrome-receipt')
    assert receipt['completed'] and receipt['accepted'] and receipt['webRTC']
    assert receipt['address'] == prior['address'] and not receipt.get('returnTransfer')
    assert all(receipt[k] != prior[k] for k in
               ('run','order','listing','termsHash','topUpId','funding','lock','settlement'))
    assert (receipt['price'],receipt['topUp'],receipt['transferFee']) == ('100000','250000','3885')
    profiles, dids = read('profiles'), read('identities')
    accounts = {role:Account(tuple(map(bytes.fromhex,profiles[role]['keys']))) for role in ('buyer','seller')}
    ordinary = {role:address_script(profiles[role]['address']) for role in accounts}
    scripts = {a.lock:role for role,a in accounts.items()}
    scripts.update({script:role for role,script in ordinary.items()})
    extension = address_script(receipt['address'])
    scripts[extension] = 'extension'
    assert len(scripts) == 5
    ids = {k:receipt[k] for k in ('topUpId','funding','lock','settlement')}
    assert len(set(ids.values())) == 4 and all(re.fullmatch('[0-9a-f]{64}',v) for v in ids.values())
    # Snapshot all relevant tables together. Release the reader before contacting the follower.
    db.execute('BEGIN')
    assert receipt.get('remaining') == '0' and receipt.get('bytes',0) > 0
    rows = db.execute("SELECT id FROM team_transfers WHERE purpose='send' AND ref=?",
                      (receipt['quoteId'],)).fetchall()
    assert rows == [(ids['topUpId'],)], 'missing or ambiguous wallet transfer'
    oid = receipt['order']
    body, signature = db.execute('SELECT body,signature FROM orders WHERE id=? AND opened=1 AND cancelled=0',
                                 (oid,)).fetchone()
    order = json.loads(body)
    assert order['network'] == 'xctest2' and order['id'] == oid and order['delivery'] == 'key'
    assert order['anchor'] == 'funding/1' and not order['separateFunding']
    assert order['listingId'] == receipt['listing'] and order['fingerprint'] == receipt['fingerprint']
    assert order['amount'] == order['sellerNet'] == receipt['price'] and order['commission'] == '0'
    assert all(order[k] == '50000' for k in ('fundingFee','lockFee','settleFee'))
    assert (order['wait'],order['margin']) == (6,36)
    assert all(order[role] == dids[role] for role in accounts)
    assert order['payerLock'] == order['refundLock'] == accounts['buyer'].lock.hex()
    assert order['payerKey'] == order['refundKey'] == accounts['buyer'].keys[0].hex()
    assert order['sellerLock'] == accounts['seller'].lock.hex()
    pub = bytes.fromhex(order['sellerKey'])
    assert sha256(pub) == accounts['seller'].keys[0]
    check_listing(order['listing'],order['listingId'],pub,bytes.fromhex(order['listingSignature']))
    listing = order['listing']['record']
    assert listing['price'] == order['amount'] and all(
        listing[k] == order[k] for k in ('seller','delivery','fingerprint','license','mode'))
    digest = commitment('order',order)
    assert digest.hex() == receipt['termsHash'] and verify(pub,digest,bytes.fromhex(signature))
    assert db.execute('''SELECT f.txid,f.vout FROM order_funding f
                         JOIN team_extension e ON f.id=e.oid AND f.txid=e.txid WHERE f.id=?''',
                      (oid,)).fetchone() == (ids['funding'],0)
    assert db.execute('SELECT id FROM rc_sent WHERE ref=?',(oid,)).fetchone() == (ids['lock'],)

    def fetch(tid):
        return db.execute('''SELECT h,pos,raw,hash FROM rc_txs JOIN rc_blocks USING(h)
                             WHERE id=?''',(tid,)).fetchone()
    rows = {k:fetch(v) for k,v in ids.items()}
    assert all(rows.values()), 'missing local confirmation'
    txs = {k:Transaction.parse(row[2]) for k,row in rows.items()}
    assert all(len(tx.inputs) == 1 for tx in txs.values())
    source = txs['topUpId'].inputs[0]
    rows['source'] = fetch(source.txid)
    assert rows['source'] and rows['source'][0] < rows['topUpId'][0]
    previous = Transaction.parse(rows['source'][2]).outputs[source.vout]
    assert previous.script == ordinary['buyer']
    payment = conditions(order,rows['lock'][0])
    index, owned = replay_r10(db,accounts.values(),payment,scripts)
    db.rollback()
    height, tip = index.tip
    assert all(index.identities[dids[k]].account == v for k,v in accounts.items())
    assert index.payments[ids['lock']] == 'claimed'
    assert [rows[k][0] for k in ids] == [receipt[k] for k in ('topUpHeight','fundingHeight','lockHeight','height')]
    assert rows['topUpId'][0] < rows['funding'][0] < rows['lock'][0]
    assert 6 <= rows['settlement'][0] - rows['lock'][0] <= 36
    assert txs['topUpId'].outputs == (TxOutput(250000,extension),
                                     TxOutput(previous.amount-253885,ordinary['buyer']))
    assert txs['funding'].outputs == (TxOutput(200000,accounts['buyer'].lock),
                                      TxOutput(0,Record.data_hash(digest).script))
    assert payment.accepts(txs['lock'],rows['lock'][0])
    assert txs['settlement'].outputs[0] == TxOutput(100000,accounts['seller'].lock)
    # Recheck the four single-input signatures against the precise previous outputs.
    redeems = {'lock':(accounts['buyer'].redeem,accounts['buyer'].keys[0]),
               'settlement':(payment.redeem,payment.claimant)}
    results = []
    point, coin = (source.txid,source.vout), previous
    for label,tid in ids.items():
        tx = txs[label]
        h,pos,raw,block = rows[label]
        assert (tx.inputs[0].txid,tx.inputs[0].vout) == point
        assert index.output_evidence(*point)['spender'] == tid
        unlock = tx.inputs[0].script
        sig, pub = unlock[3:2424],unlock[2427:3740]
        redeem, signer = redeems.get(label,(None,None))
        if redeem is None:
            assert unlock == CScript([sig,pub]) and p2pqh(pub) == coin.script
        else:
            assert sha256(pub) == signer
            if label == 'lock':
                assert unlock == CScript([sig,pub,0,redeem])
            else:
                revealed = unlock[3741:3773]
                assert unlock == CScript([sig,pub,revealed,1,redeem]) and sha256(revealed) == payment.secret_hash
        assert verify(pub,tx.sighash(0,coin,redeem),sig,'xctest2')
        fee = tx.fee([coin])
        assert fee == (3885 if label == 'topUpId' else 50000)
        point, coin = (tid,0),tx.outputs[0]
        results.append(dict(action=label,txId=tid,height=h,index=pos,block=block,fee=fee,
                            amount=coin.amount,confirmations=height+1-h))

    # Reconstruct balances at both historical heights, even if the QA roles transact again later.
    def balances(at):
        totals = dict(buyer=0,seller=0,extension=0)
        for point,out in owned.items():
            ev = index.output_evidence(*point)
            if ev['source_height'] <= at and (ev['spent_height'] is None or ev['spent_height'] > at):
                totals[scripts[out.script]] += out.amount
        return totals
    before = balances(rows['topUpId'][0]-1)
    after = balances(rows['settlement'][0])
    assert before == dict(buyer=int(receipt['before']['buyer']),seller=int(receipt['before']['seller']),extension=0)
    assert after == dict(buyer=before['buyer']-253885,seller=before['seller']+100000,extension=0)
    if 'after' in receipt:
        assert all(after[k] == int(receipt['after'][k]) for k in accounts)
    result = dict(checkedAt=datetime.now(timezone.utc).isoformat(),network='xctest2',
                  mode='local' if local else 'remote',remoteVerified=False,height=height,tip=tip,
                  checkpoints=[102,2073],order=oid,transactions=results,before=before,after=after,
                  unitsPerTestCoin=100000000,fees=sum(r['fee'] for r in results),verified=True)
    if not local:
        with closing(Remote()) as remote:
            rules = remote.rules()
            assert rules['network']=='xctest2' and rules['genesis']==GENESIS
            assert remote.call('getblockhash',102)==CHECKPOINT and remote.call('getblockhash',2073)==ANCHOR
            assert remote.call('getblockhash',height)==tip, 'local tip not on current remote branch'
            blocks = {b['height']:b for b in remote.get_blocks(sorted({row[0] for row in rows.values()}))}
            for h,pos,raw,block in rows.values():
                b = blocks[h]
                assert b['network']=='xctest2' and b['genesis']==GENESIS and b['tip']==rules['tip']
                assert b['block_hash']==block and b['transactions'][pos].serialize()==raw
            assert remote.call('getbestblockhash')==rules['tip'], 'tip changed, rerun'
            result.update(remoteVerified=True,remoteHeight=rules['next_height']-1,remoteTip=rules['tip'])
    return result


def cross_check_gateway(result):
    """Compare local signed bytes with the extension service's independent live index."""
    def get(path):
        with closing(http.client.HTTPConnection('127.0.0.1',24961,timeout=30)) as conn:
            conn.request('GET','/v1/'+path)
            response = conn.getresponse()
            assert response.status == 200, ('wallet verification unavailable',response.status)
            return json.loads(response.read())
    status = get('status')
    assert status['genesis'] == GENESIS and status['checkpoint'] == CHECKPOINT
    assert status['network'] == 'xctest2' and status['teamAnchor'] == ANCHOR
    assert status['height'] == result['height'] and status['tip'] == result['tip'], 'sync required'
    # Compare counts only after both readings attest the same chain tip.
    entries = [(row, get('tx/'+row['txId'])) for row in result['transactions']]
    assert get('status')['tip'] == status['tip'], 'tip changed, rerun the read-only audit'
    for row, tx in entries:
        assert tx == dict(txid=row['txId'],height=row['height'],state='confirmed',
                          confirmations=row['confirmations']), 'gateway mismatch: ' + row['action']
    result.update(mode='gateway',gatewayVerified=True,gatewayHeight=status['height'])


def main():
    if not __debug__ or sys.argv[1:] not in (['--team'],['--team','--partial'],
                                             ['--team','--r10'],['--team','--r10','--local'],['--team','--r10','--gateway']):
        raise SystemExit('Use --team [--partial | --r10 [--local | --gateway]] on the dedicated QA machine')
    home=Path(os.environ['WEB3AI_HOME']).resolve()
    def read(name):return json.loads((home/(name+'.json')).read_bytes())
    partial='--partial' in sys.argv
    with closing(sqlite3.connect((home/'chain.db').as_uri()+'?mode=ro',uri=True)) as db:
        if '--r10' in sys.argv:
            gateway = '--gateway' in sys.argv
            result = audit_r10(db,read,gateway or '--local' in sys.argv)
            if gateway:
                cross_check_gateway(result)
        else:
            with closing(Remote()) as client:
                result=audit(client,db,read,partial)
    print(json.dumps(result,ensure_ascii=False,indent=2))


if __name__=='__main__':main()
