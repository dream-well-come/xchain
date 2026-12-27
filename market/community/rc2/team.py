"""核对 RC2 团队链及本进程的社区索引。只读自有节点，不创建 SSH 隧道。"""
import argparse
import json
from pathlib import Path
from xchain import Client
from chain import Chain, GENESIS
from terms import require

CHECKPOINT = 'eb3ff50ffac03f757d5d0d509c9490b299fe24fa843622f079f78607a1b08224'
HISTORY = '4d542100ceed696cacedfcbe5d777e0dea2f5942b4c62c71a15f71476aee8b8b'


def check_team(client, *, server_local=False):
    client.rules()
    rpc=client.call
    peer='127.0.0.1:24680' if server_local else '127.0.0.1:24690'
    require(any(p['addr']==peer and not p['inbound'] and 'XCR2Team102119' in p['subver']
                for p in rpc('getpeerinfo')), '请先连接授权的团队节点')
    require(rpc('getblockcount')>=102 and rpc('getblockhash',102)==CHECKPOINT
            and HISTORY in rpc('getblock',CHECKPOINT,1)['tx'] and rpc('verifychain',4,10),
            '未通过团队链检查点验证')
    return client


def team_client(datadir=None, port=41832, *, server_local=False):
    cookie=Path(datadir or Path.home()/'rc2-team-data/data')/'xctest2/.cookie'
    require(cookie.is_file(),'未找到指南指定的本机团队节点，请先完成授权连接和同步')
    return check_team(Client(port,cookie=cookie,genesis=GENESIS),server_local=server_local)


def replay(client):
    """用空的社区索引重放公开交易，不创建钱包，也不假定历史交易是社区成交。"""
    chain=Chain(client, ':memory:', ())
    try:
        chain.sync()
        tx=chain.tx(HISTORY)
        require(tx and tx.txid==HISTORY, '社区索引未找到指定交易')
        receipt=client.status(tx,block_hash=CHECKPOINT)
        require(receipt['state']=='confirmed' and receipt['tip']==chain.tip
                and receipt['confirmations']==chain.height-101, '历史交易与当前链尖不一致')
        return dict(height=chain.height,tip=chain.tip,confirmations=receipt['confirmations'],
                    transactions=chain.db.execute('SELECT COUNT(*) FROM rc_txs').fetchone()[0],
                    protocol_issues=len(chain.index.issues))
    finally:
        chain.close()


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--datadir',type=Path)
    parser.add_argument('--port',type=int,default=41832)
    parser.add_argument('--server-local',action='store_true',help='在服务器工作目录运行自有节点，直连回环 P2P 24680')
    parser.add_argument('--replay',action='store_true',help='在内存中重放区块并核对第 102 块历史交易')
    args=parser.parse_args()
    try:
        client=team_client(args.datadir,args.port,server_local=args.server_local)
        print('团队链已通过核对，当前高度',client.call('getblockcount'))
        if args.replay:
            print(json.dumps(replay(client)))
    except ValueError as e:
        raise SystemExit(str(e))
