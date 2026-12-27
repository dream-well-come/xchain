"""One fixed xctest2 QA allocation to two disposable plugin profiles.

Run with .runtime/wallet-python/bin/python -IB scripts/qa/lite_allocations.py
and either --check or --team-allocate. Both homes must be private. No RPC,
key material or authorization tokens in the journal or console output.
"""
import argparse
from contextlib import closing, ExitStack
import fcntl
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time

from xchain import address, address_script, p2pqh, script_address, sha256, Transaction, TxOutput
from xchain.protocol import Account
from xchain.team import CHECKPOINT

ORIGIN = 'http://127.0.0.1:4197'
NETWORK = 'xctest2'
ANCHOR = '59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6'
ROLES = {'seller': '团队测试卖家', 'buyer': '团队测试买家'}
STEPS = [('seller', 'registration', 150000), ('buyer', 'registration', 150000),
         ('buyer', 'order', 250000)]
FEE_CAP = 25000


class Stop(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Stop(reason)


def word(value):
    return isinstance(value, str) and re.fullmatch('[0-9a-f]{64}', value)


def units(value):
    require(isinstance(value, str) and re.fullmatch('0|[1-9][0-9]{0,15}', value), '金额异常')
    return int(value)


def private(path, directory=False):
    info = path.lstat()
    require(path.is_absolute() and path.resolve() == path and info.st_uid == os.getuid()
            and not info.st_mode & 0o077 and (stat.S_ISDIR(info.st_mode) if directory else
            stat.S_ISREG(info.st_mode) and info.st_nlink == 1), '请核对私有目录和文件权限')
    return path


def read(path):
    with private(path).open('rb') as stream:
        data = stream.read(65537)
    require(len(data) <= 65536, '文件过大')
    return json.loads(data)


def save(file, state):
    with tempfile.NamedTemporaryFile('w', dir=file.parent, delete=False) as tmp:
        json.dump(state, tmp, indent=2, sort_keys=True)
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name, file)
    fd = os.open(file.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def check_host(home):
    # Never send role tokens to an arbitrary listener occupying the old port.
    def lsof(*flags):
        return subprocess.check_output(['/usr/sbin/lsof', '-nP', '-a', '-Fpun', *flags],
                                       text=True, stderr=subprocess.DEVNULL).splitlines()
    lines = lsof('-iTCP:4197', '-sTCP:LISTEN')
    pids = [s[1:] for s in lines if s.startswith('p')]
    require(len(pids) == 1 and 'u'+str(os.getuid()) in lines and
            [s for s in lines if s.startswith('n')] == ['n127.0.0.1:4197'] and
            'n'+str(private(home/'board.db')) in lsof('-p', pids[0]), '4197 不是原团队工作台')
    cmd = subprocess.check_output(['/bin/ps','-ww','-p',pids[0],'-o','args='], text=True)
    require('market/community/rc2/server.mjs --provider ' in cmd and
            cmd.strip().endswith('/scripts/team/site.py'), '团队工作台程序不符')


def api(path, data=None, cookie=None):
    headers = {'Origin': ORIGIN, 'Content-Type': 'application/json'}
    if cookie:
        headers['Cookie'] = cookie
    if path == 'team-health':
        headers = {'X-Web3AI-Probe':'r9'}
    with closing(HTTPConnection('127.0.0.1', 4197, timeout=75)) as conn:
        conn.request('POST' if data is not None else 'GET', '/api/'+path,
                     json.dumps(data) if data is not None else None, headers)
        res = conn.getresponse()
        require(res.status == 200, f'{path} HTTP {res.status}，请先核对工作台与原回执')
        result = json.loads(res.read(262144))
        require(isinstance(result, dict) and 'error' not in result, '接口返回异常')
        if path == 'login':
            token = res.getheader('Set-Cookie', '').split(';')[0]
            require(re.fullmatch(r'web3ai_team_4197=[A-Za-z0-9_-]{43}', token), '团队会话不符')
            return result, token
        return result


def health():
    data = api('team-health')
    require(data.get('network') == NETWORK and data.get('ready') is True and
            data['height'] >= 2073 and 0 <= data['claimantAgeMs'] <= 30000, '团队链未就绪')


def logout(cookie):
    try:
        api('logout', {}, cookie)
    except Exception:
        print('本次临时会话退出待核实', file=sys.stderr)


def wallet(role, user):
    did, cookie = user
    w = api('wallet', cookie=cookie)
    require(w['mode'] == 'team' and w['connected'] is True and w['network'] == NETWORK
            and w['name'] == ROLES[role] and w['height'] >= 2073 and w['did'] == did
            and units(w['available']) == units(w['ordinary']) + units(w['market']),
            '原工作台测试角色不符')
    return w


def devices(path, db):
    data = read(path)
    require(set(data) == set(ROLES), '需要两份独立的插件连接回执')
    targets, used = {}, set()
    for role, item in data.items():
        require(set(item) in [set('network status did height tip address account publicKey refundPublicKey'.split()),
                              set('network status did height tip address account publicKey refundPublicKey walletFunding'.split())]
                and item['network'] == NETWORK and item['status'] == 'unregistered' and item['did'] is None
                and item.get('walletFunding', True) is True and type(item['height']) is int
                and item['height'] >= 2073 and word(item['tip'])
                and db.execute('SELECT hash FROM rc_blocks WHERE h=?',(item['height'],)).fetchone() == (item['tip'],),
                '需使用当前团队链的全新插件身份')
        desc = item['account']
        require(set(desc) == {'keys','delay'} and len(desc['keys']) == 3 and all(map(word,desc['keys']))
                and type(desc['delay']) is int and 720 <= desc['delay'] <= 5040, '插件账户结构无效')
        account = Account(tuple(map(bytes.fromhex,desc['keys'])), desc['delay'])
        require(all(re.fullmatch('01[0-9a-f]{2624}',item[k]) for k in ('publicKey','refundPublicKey')),
                '日常或退款公钥无效')
        key = bytes.fromhex(item['publicKey'])
        keys = set(account.keys) | {sha256(bytes.fromhex(item['refundPublicKey']))}
        require(len(keys) == 4 and not used.intersection(keys) and sha256(key) == account.keys[0]
                and script_address(account.redeem) == item['address'], '两设备权限不独立或日常公钥不匹配')
        used.update(keys)
        targets[role] = address(key, NETWORK)
        require(address_script(targets[role]) == p2pqh(key), '日常地址不匹配')
    return targets


def receipt(db, wallet_data, row):
    # A lost HTTP response is resolved only through the original durable quote.
    # Neither a missing tx nor a reorg is permission to issue a new send.
    matches = db.execute("""SELECT t.id,t.raw,r.h,r.raw FROM team_transfers t
        LEFT JOIN rc_txs r ON r.id=t.id WHERE t.purpose='send' AND t.ref=? AND t.owner=?""",
        (row['quoteId'],address_script(wallet_data['address']))).fetchall()
    require(len(matches) == 1, '原报价未找到唯一转账，停止且不重发')
    txid,raw,h,confirmed = matches[0]
    tx = Transaction.parse(raw)
    require(word(txid) and tx.txid == txid and tx.serialize() == raw and row.get('txid',txid) == txid
            and tx.outputs[0] == TxOutput(row['amount'],address_script(row['address']))
            and (len(tx.outputs)==1 or len(tx.outputs)==2 and
                 tx.outputs[1].script == address_script(wallet_data['address'])), '转账原件或找零不匹配')
    prev = []
    for i in tx.inputs:
        data = db.execute('SELECT raw FROM rc_txs WHERE id=?',(i.txid,)).fetchone()
        require(data, '前序交易待核实')
        parent = Transaction.parse(data[0])
        require(parent.txid == i.txid, '前序交易编号不符')
        prev.append(parent.outputs[i.vout])
    require(tx.fee(prev) == row['fee'], '转账手续费不符')
    row['txid'] = txid
    history = [e for e in wallet_data['history'] if e['txId'] == txid]
    require(len(history) == 1 and history[0]['amount'] == str(-row['amount'] - row['fee']),
            '交易待核实，禁止再次转账')
    item = history[0]
    if h is None:
        require(row['status'] != 'confirmed' and item['height'] is None and item['confirmations']==0,
                '交易撤块或状态不符')
        row.update(status='pending', confirmations=0)
    else:
        require(confirmed == raw and item['height'] == h and
                item['confirmations'] == wallet_data['height']+1-h > 0, '确认块不一致')
        row.update(status='confirmed',height=h,confirmations=item['confirmations'])


def allocate(home, folder, users):
    require(folder != home, '两套测试目录必须独立')
    path = folder/'allocations.json'
    with ExitStack() as stack:
        lock = stack.enter_context(open(folder/'.allocation.lock','a',opener=lambda p,f: os.open(p,f|os.O_NOFOLLOW,0o600)))
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        db = stack.enter_context(closing(sqlite3.connect(private(home/'chain.db').as_uri()+'?mode=ro',uri=True)))
        require(dict(db.execute('SELECT h,hash FROM rc_blocks WHERE h IN (102,2073)')) ==
                {102:CHECKPOINT,2073:ANCHOR}, '团队历史锚点不符')
        targets = devices(folder/'devices.json', db)
        state = read(path) if os.path.lexists(path) else {k:{} for k in ROLES}
        require(set(state) == set(ROLES) and not set(state['seller'])-{'registration'}
                and not set(state['buyer'])-{'order','registration'}, '账本格式异常')
        for role,key,amount in STEPS:
            if key in state[role]:
                row = state[role][key]
                require(row['address']==targets[role] and row['amount']==amount and row['vout']==0
                        and row['status'] in ('requested','pending','confirmed','unknown')
                        and word(row['quoteId']) and type(row['fee']) is int and row['fee']>0,
                        '原回执不符，不可重新分配')
        # Reject reusing a device or removing a prior local intent.
        for role,dest in targets.items():
            refs = {r['quoteId'] for r in state[role].values()}
            script = address_script(dest)
            for ref,raw in db.execute("SELECT ref,raw FROM team_transfers WHERE purpose='send' AND instr(raw,?)>0",(script,)):
                if Transaction.parse(raw).outputs[0].script == script:
                    require(ref in refs, '日常地址已有其他拨付，不再转账')
        deadline=time.monotonic()+1200
        while True:
            seen, complete = set(), True
            spent = sum(r['fee'] for group in state.values() for r in group.values())
            require(spent <= FEE_CAP,'手续费超限')
            for role,key,amount in STEPS:
                if role in seen:
                    continue
                did,cookie = users[role]
                w = wallet(role, users[role])
                if key in state[role]:
                    row = state[role][key]
                    before = row['status']
                    receipt(db,w,row)
                    save(path,state)
                    if before != row['status']:
                        print(role,key,row['status'],row['txid'],'fee',row['fee'],flush=True)
                    if row['status']=='confirmed':
                        continue
                else:
                    health()
                    require(w['pending']=='0' and w['reserved']=='0' and not w['unresolved']
                            and all(e['confirmations']>0 for e in w['history']), '原钱包有在途或预留金额')
                    data = dict(did=did,address=targets[role],amount=str(amount))
                    q = api('wallet/quote',data,cookie)
                    fee=units(q['fee'])
                    require(q['address']==data['address'] and q['amount']==data['amount'] and word(q['quoteId'])
                            and fee>0 and spent+fee<=FEE_CAP and units(q['total'])==amount+fee and
                            units(q['change'])+amount+fee<=units(w['available']),'报价、余额或费用超限')
                    row = dict(address=targets[role],vout=0,amount=amount,fee=fee,
                               quoteId=q['quoteId'],status='requested')
                    state[role][key] = row
                    save(path,state)
                    result = api('wallet/send',dict(data,quoteId=q['quoteId']),cookie)
                    require(word(result.get('txId')) and result.get('status') in ('confirmed','pending','unknown','conflict'),
                            '回执不明，核对原单')
                    row.update(txid=result['txId'],status=result['status'])
                    save(path,state)
                    print(role,key,row['status'],row['txid'],'fee',fee,flush=True)
                    require(result['status'] in ('confirmed','pending'),'交易冲突或不明，不重发')
                    spent+=fee
                seen.add(role)
                complete=False
            if complete:
                print('All three outputs confirmed. Total fee in minimum units:',spent,flush=True)
                return
            require(time.monotonic()<deadline,'等待确认超时，保留原回执')
            time.sleep(10)


def main():
    os.umask(0o077)
    parser=argparse.ArgumentParser(description=__doc__)
    mode=parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--check',action='store_true')
    mode.add_argument('--team-allocate',action='store_true')
    args=parser.parse_args()
    home=private(Path(os.environ['WEB3AI_HOME']),True)
    check_host(home)
    health()
    ids=read(home/'identities.json')
    require(set(ids)=={'buyer','seller','refund'} and len(set(ids.values()))==3 and all(map(word,ids.values())),
            '需要三份原工作台测试身份')
    users={}
    with ExitStack() as stack:
        for role in ROLES:
            session,cookie=api('login',dict(token=read(home/'access.json')[role]))
            stack.callback(logout,cookie)
            require(session==dict(did=ids[role],role=role),'登录角色不符')
            users[role]=(ids[role],cookie)
            w=wallet(role,users[role])
            print(role,'height',w['height'],'available',w['available'],'reserved',w['reserved'],
                  'pending',w['pending'],'unresolved',len(w['unresolved']),flush=True)
        if args.team_allocate:
            allocate(home,private(Path(os.environ['WEB3AI_LITE_HOME']),True),users)


if __name__ == '__main__':
    try:
        main()
    except Stop as e:
        sys.exit(str(e))
    except Exception as e:
        sys.exit('操作暂停，检查工作台与原回执，禁止重复转账。'+type(e).__name__)
