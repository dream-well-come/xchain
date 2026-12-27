"""Offline audit of one completed Lite plugin sale in WEB3AI_LITE_HOME."""
from contextlib import closing
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import traceback

from xchain import CScript, Transaction, TxOutput, address, p2pqh, script_address, sha256, verify
from xchain.protocol import Account, CREDENTIAL, ProtocolIndex, Record
from xchain.team import CHECKPOINT, GENESIS

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT/'market/community/rc2'), str(ROOT/'wallet/upstream/backend')]
from server.spending import source
from terms import approved, canonical, check_listing, commitment, conditions, hashes

ANCHOR = '59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6'
PRICE, FEE = 100_000, 50_000
ROLES = ('seller', 'buyer')


def replay(db, accounts, payment):
    """Rebuild only from the cached active branch, including raw transaction ordering."""
    index = ProtocolIndex(complete=True, accounts=accounts, payments=(payment,))
    anchors = {102: CHECKPOINT, 2073: ANCHOR}
    for h, block, parent, count in db.execute('SELECT h,hash,parent,n FROM rc_blocks ORDER BY h'):
        if h == 1:
            assert parent == GENESIS
        if h in anchors:
            assert block == anchors.pop(h)
        txs = []
        for tid, pos, raw in db.execute('SELECT id,pos,raw FROM rc_txs WHERE h=? ORDER BY pos', (h,)):
            tx = Transaction.parse(raw)
            assert tx.txid == tid and tx.serialize() == raw and pos == len(txs)
            txs.append(tx)
        assert len(txs) == count > 0
        index.connect_block(h, block, txs, parent, network='xctest2')
    assert index.complete and not anchors
    return index


def audit(db, receipt, allocations):
    assert receipt['network'] == 'xctest2' and receipt['verified'] is receipt['delivered'] is True
    assert receipt['ledger'] == dict(price=PRICE, tradeFees=3*FEE, registrationFees=2*FEE)
    assert set(allocations) == set(ROLES) and set(allocations['seller']) == {'registration'}
    assert set(allocations['buyer']) == {'registration', 'order'}
    oid = receipt['order']
    assert re.fullmatch('[0-9a-f]{32}', oid) and re.fullmatch('[0-9a-f]{32}', receipt['nonce'])
    body, sig, proof = db.execute('''SELECT body,signature,proof FROM orders WHERE id=?
        AND opened=1 AND cancelled=0 AND issue=0''', (oid,)).fetchone()
    order = json.loads(body)
    assert canonical(order) == body and order['network'] == 'xctest2' and order['id'] == oid
    assert order['delivery'] == 'link' and order['anchor'] == 'funding/1' and not order['separateFunding']
    assert order['amount'] == order['sellerNet'] == str(PRICE) and order['commission'] == '0'
    assert all(order[k] == str(FEE) for k in ('fundingFee', 'lockFee', 'settleFee'))
    assert (order['wait'], order['margin']) == (6, 36)
    url = 'https://private-lite.example/' + receipt['nonce'] + '?v=4#sample'
    assert order['fingerprint'] == 'link-v1:' + sha256(b'DataSovereign/link-v1\0'+url.encode()).hex()
    hashes(order)
    digest = commitment('order', order)
    assert digest.hex() == receipt['termsHash'] and order['listingId'] == receipt['listing']
    accounts, pubs, keys = {}, {}, set()
    for role in ROLES:
        did = receipt[role+'Registration']
        assert did == order[role] == order[role+'Credential']
        desc, pub, refund = db.execute('SELECT account,pub,refund FROM web_accounts WHERE did=?', (did,)).fetchone()
        desc = json.loads(desc)
        a = Account(tuple(map(bytes.fromhex, desc['keys'])), desc['delay'])
        assert sha256(pub) == a.keys[0] and receipt['addresses'][role] == script_address(a.redeem)
        keys.update((*a.keys, sha256(refund)))
        accounts[role], pubs[role] = a, pub
        if role == 'buyer':
            assert order['refundKey'] == sha256(refund).hex()
            assert order['payerKey'] == order['refundController'] == a.keys[0].hex()
            assert order['payerLock'] == order['refundLock'] == a.lock.hex()
    assert len(keys) == 8 and bytes.fromhex(order['claimant']) not in keys
    seller = pubs['seller']
    assert order['sellerLock'] == accounts['seller'].lock.hex() and order['sellerKey'] == seller.hex()
    listing, signer, signature = db.execute('SELECT body,pubkey,signature FROM signed_listings WHERE id=?',
                                            (receipt['listing'],)).fetchone()
    assert signer == seller and listing == canonical(order['listing']) and signature.hex() == order['listingSignature']
    assert signature.startswith(b'WEB1\x01') and bytes.fromhex(sig).startswith(b'WEB1\x01')
    check_listing(order['listing'], receipt['listing'], seller, signature)
    assert approved(seller, digest, bytes.fromhex(sig), 'order')
    item = order['listing']['record']
    assert item['price'] == order['amount'] and all(item[k] == order[k] for k in
        ('seller', 'delivery', 'fingerprint', 'license', 'mode'))

    ids = {role+'Registration': order[role] for role in ROLES}
    ids.update(funding=receipt['termsTxId'], lock=receipt['lockTxId'], claim=receipt['txId'])
    assert db.execute('SELECT txid,vout FROM order_funding WHERE id=?', (oid,)).fetchone() == (ids['funding'], 0)
    assert db.execute('SELECT id,parent,vout FROM rc_sent WHERE ref=?', (oid,)).fetchone() == (
        ids['lock'], ids['funding'], 0)
    allocations_by_step = {role+'-'+k: row for role in ROLES for k,row in allocations[role].items()}
    ids.update({k: row['txid'] for k,row in allocations_by_step.items()})
    assert len(set(ids.values())) == 8 and all(re.fullmatch('[0-9a-f]{64}', tid) for tid in ids.values())

    def fetch(tid):
        h, raw = db.execute('SELECT h,raw FROM rc_txs JOIN rc_blocks USING(h) WHERE id=?', (tid,)).fetchone()
        tx = Transaction.parse(raw)
        assert tx.txid == tid and tx.serialize() == raw
        return h, tx

    rows = {k: fetch(tid) for k,tid in ids.items()}
    assert receipt['heights'] == {k: rows[k][0] for k in ('funding', 'lock', 'claim')}
    assert max(rows[r+'Registration'][0] for r in ROLES) < rows['funding'][0]
    payment = conditions(order, rows['lock'][0])
    index = replay(db, accounts.values(), payment)
    assert index.payments[ids['lock']] == 'claimed' and payment.accepts(rows['lock'][1], payment.block)
    assert payment.block + 6 <= rows['claim'][0] <= payment.deadline
    for role in ROLES:
        reg = role+'Registration'
        a = accounts[role]
        assert index.identities[ids[reg]].account == a
        assert rows[reg][1].outputs == (TxOutput(CREDENTIAL, a.identity_lock), TxOutput(0, a.registration.script))
    assert rows['funding'][1].outputs == (TxOutput(PRICE+2*FEE, accounts['buyer'].lock),
                                        TxOutput(0, Record.data_hash(digest).script))
    assert rows['claim'][1].outputs[0] == TxOutput(PRICE, accounts['seller'].lock)
    parents = {role+'Registration': role+'-registration' for role in ROLES}
    parents.update(funding='buyer-order', lock='funding', claim='lock')
    results = []
    for step, (h, tx) in sorted(rows.items(), key=lambda item: item[1][0]):
        assert h > 2073 and tx.inputs
        if step in parents:
            prev, = tx.inputs
            assert (prev.txid, prev.vout) == (ids[parents[step]], 0)
        coins, owners = [], set()
        for n, prev in enumerate(tx.inputs):
            height, parent = fetch(prev.txid)
            assert height < h and index.output_evidence(prev.txid, prev.vout)['spender'] == tx.txid
            coin = parent.outputs[prev.vout]
            coins.append(coin)
            if step == 'claim':
                raw = prev.script
                signature, pub, secret = raw[3:2424], raw[2427:3740], raw[3741:3773]
                assert raw == CScript([signature, pub, secret, 1, payment.redeem])
                assert sha256(secret) == payment.secret_hash and sha256(pub) == payment.claimant
                assert verify(pub, tx.sighash(n, coin, payment.redeem), signature, 'xctest2')
                assert verify(pub, commitment('custody', order), bytes.fromhex(proof), 'xctest2')
            else:
                src = source(prev)
                assert src.verifies(tx, n, coin)
                owners.add(src.pub)
        fee = tx.fee(coins)
        if step in allocations_by_step:
            row = allocations_by_step[step]
            role, purpose = step.split('-')
            value = CREDENTIAL+FEE if purpose == 'registration' else PRICE+3*FEE
            assert row['status'] == 'confirmed' and row['height'] == h and row['vout'] == 0
            assert row['address'] == address(pubs[role]) and row['amount'] == value and row['fee'] == fee > 0
            assert tx.outputs[0] == TxOutput(value, p2pqh(pubs[role]))
            owner, = owners
            assert len(tx.outputs) == 1 or (len(tx.outputs) == 2 and tx.outputs[1].script == p2pqh(owner))
        else:
            assert fee == FEE
        results.append(dict(action=step, txId=tx.txid, height=h, amount=tx.outputs[0].amount,
                            fee=fee, confirmations=index.tip[0]+1-h))
    total = sum(r['fee'] for r in results)
    assert 0 < total - 5*FEE <= 25_000
    return dict(network='xctest2', source='local-snapshot', height=index.tip[0], verified=True,
                unitsPerTestCoin=100_000_000, transactions=results, totalFees=total)


def main():
    if not __debug__ or sys.argv[1:]:
        raise SystemExit('Use .runtime/wallet-python/bin/python -IB scripts/qa/lite_audit.py')
    home = Path(os.environ['WEB3AI_LITE_HOME'])
    assert home.is_absolute() and home.resolve() == home and home != Path.home()
    for path in (home, home/'lite-team-trade.json', home/'allocations.json', home/'chain.db'):
        info = path.lstat()
        assert not path.is_symlink() and info.st_uid == os.getuid() and not info.st_mode & 0o077
        assert path.is_dir() if path == home else path.is_file() and info.st_nlink == 1
    receipt, allocations = (json.loads((home/name).read_bytes()) for name in ('lite-team-trade.json','allocations.json'))
    with closing(sqlite3.connect((home/'chain.db').as_uri()+'?mode=ro', uri=True)) as db:
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')
        result = audit(db, receipt, allocations)
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        frames = [(f.name, f.lineno) for f in traceback.extract_tb(exc.__traceback__) if f.filename == __file__]
        sys.exit(f'Audit stopped: {type(exc).__name__} {frames}')
