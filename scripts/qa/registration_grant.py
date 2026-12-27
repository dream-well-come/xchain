"""One approved QA grant from the original buyer to a fresh ordinary wallet.

--check is read-only apart from login/logout. --grant records intent before
the single send. Once grant.json exists, both modes can only reconcile it.
"""
from contextlib import closing
import fcntl
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
from urllib.parse import quote

from xchain import address_script

sys.path.insert(0, str(Path(__file__).resolve().parent))
import lite_allocations as qa
from lite_allocations import require

AMOUNT = 165_000
MAX_FEE = 10_000
ROLE = 'buyer'


def recipient(folder):
    value = qa.read(folder/'device.json')['ordinary']
    require(isinstance(value,str) and re.fullmatch('xctesttwo:[a-z0-9]{61}', value),
            '需要团队普通收款地址')
    script = address_script(value,qa.NETWORK)
    require(len(script)==37 and script.startswith(bytes.fromhex('76a820'))
            and script.endswith(bytes.fromhex('88bd')) and any(script[3:35]), '普通地址脚本不符')
    return value


def fresh(db, target):
    # Include local unconfirmed/unknown sends even if the receipt was lost.
    script = address_script(target,qa.NETWORK)
    require(not db.execute('SELECT 1 FROM team_transfers WHERE instr(raw,?)>0 LIMIT 1',(script,)).fetchone()
            and not db.execute('SELECT 1 FROM rc_txs WHERE instr(raw,?)>0 LIMIT 1',(script,)).fetchone(),
            '收款地址已有记录，禁止再次拨款')
    # The community wallet additionally checks mempool deposits.
    with closing(HTTPConnection('127.0.0.1',4178,timeout=18)) as client:
        client.request('GET','/api/extension/v1/wallet/'+quote(target,safe=''),
                       headers={'X-Web3AI-Wallet':'2.2'})
        response = client.getresponse()
        require(response.status==200, '尚未从本机团队社区核实收款地址')
        view = json.loads(response.read(65536))
    require(view['network']==qa.NETWORK and not view.get('lab') and view['address']==target
            and view['teamAnchor']==qa.ANCHOR and view['checkpoint']==qa.CHECKPOINT
            and view['height']>=2073 and qa.word(view['tip'])
            and db.execute('SELECT hash FROM rc_blocks WHERE h=?',(view['height'],)).fetchone()==(view['tip'],)
            and all(type(view[k]) is int and not view[k] for k in ('available','pending','immature'))
            and view['history']==view['utxos']==[], '新钱包余额、历史或链尖待核实')


def reconcile(path, db, user, target, wait):
    row = qa.read(path)
    require(row['address']==target and row['amount']==AMOUNT and row['vout']==0
            and row['role']==ROLE and qa.word(row['quoteId'])
            and type(row['fee']) is int and 0<row['fee']<=MAX_FEE
            and row['status'] in ('requested','pending','confirmed','unknown'),
            '原拨款单不符或已冲突，禁止重发')
    deadline = time.monotonic()+600
    while True:
        qa.receipt(db,qa.wallet(ROLE,user),row)
        if wait:
            qa.save(path,row)
        if not wait or row['status']=='confirmed':
            print('Grant',row['status'],'amount',AMOUNT,'fee',row['fee'],'confirmations',row['confirmations'])
            return
        require(time.monotonic()<deadline, '拨款尚待原交易确认，请仅核对原回执')
        time.sleep(10)


def grant_or_check(db, folder, user, grant):
    path = folder/'grant.json'
    target = recipient(folder)
    if os.path.lexists(path):
        return reconcile(path,db,user,target,grant)
    w = qa.wallet(ROLE,user)
    require(w['pending']=='0' and w['reserved']=='0' and not w['unresolved']
            and all(item['confirmations']>0 for item in w['history']),
            '原工作台存在在途或预留金额')
    fresh(db,target)
    data = dict(did=user[0],address=target,amount=str(AMOUNT))
    q = qa.api('wallet/quote',data,user[1])
    fee = qa.units(q['fee'])
    require(q['address']==target and q['amount']==data['amount'] and qa.word(q['quoteId'])
            and 0<fee<=MAX_FEE and qa.units(q['total'])==AMOUNT+fee
            and qa.units(q['change'])+AMOUNT+fee<=qa.units(w['available']), '拨款费用、金额或余额不符')
    print('Verified team QA recipient, amount',AMOUNT,'fee',fee,flush=True)
    if not grant:
        return
    require(recipient(folder)==target,'收款地址发生变化')
    row = dict(role=ROLE,address=target,vout=0,amount=AMOUNT,fee=fee,
               quoteId=q['quoteId'],status='requested')
    # Never clobber an existing intent, even after a crash during this write.
    with path.open('x') as file:
        json.dump(row,file)
        file.flush()
        os.fsync(file.fileno())
    qa.save(path,row)
    result = qa.api('wallet/send',dict(data,quoteId=row['quoteId']),user[1])
    require(qa.word(result.get('txId')) and result.get('status') in ('confirmed','pending','unknown','conflict'),
            '拨款回执异常，禁止重发')
    row.update(txid=result['txId'],status=result['status'])
    qa.save(path,row)
    print('Recorded grant',row['status'],flush=True)
    require(row['status'] in ('pending','confirmed'),'原拨款状态待核实，禁止重发')
    reconcile(path,db,user,target,True)


def main():
    require(sys.argv[1:] in (['--check'],['--grant']), '请选择 --check 或 --grant')
    grant = sys.argv[1]=='--grant'
    os.umask(0o077)
    home = qa.private(Path(os.environ['WEB3AI_HOME']),True)
    lite = qa.private(Path(os.environ['WEB3AI_LITE_HOME']),True)
    require(home!=lite,'团队工作台与测试目录必须独立')
    qa.check_host(home)
    qa.health()
    print('Verified 4197 team workbench and xctest2 health',flush=True)
    folder = lite/'qa-did-221'
    if not grant and not os.path.lexists(folder/'device.json'):
        print('Waiting for the QA device')
        return
    qa.private(folder,True)
    ids = qa.read(home/'identities.json')
    require(set(ids)=={'buyer','seller','refund'} and len(set(ids.values()))==3 and all(map(qa.word,ids.values())),
            '工作台测试身份不符')
    with qa.private(folder/'device.json').open('rb') as lock, \
            closing(sqlite3.connect(qa.private(home/'chain.db').as_uri()+'?mode=ro',uri=True)) as db:
        if grant:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        require(dict(db.execute('SELECT h,hash FROM rc_blocks WHERE h IN (102,2073)'))==
                {102:qa.CHECKPOINT,2073:qa.ANCHOR}, '工作台团队链检查点不符')
        session,cookie = qa.api('login',dict(token=qa.read(home/'access.json')[ROLE]))
        try:
            require(session==dict(did=ids[ROLE],role=ROLE), '工作台角色不符')
            grant_or_check(db,folder,(ids[ROLE],cookie),grant)
        finally:
            qa.logout(cookie)


if __name__=='__main__':
    try:
        main()
    except qa.Stop as exc:
        sys.exit(str(exc))
    except Exception as exc:
        sys.exit('已暂停，请核对原拨款回执，禁止重复拨款。'+type(exc).__name__)
