"""只接受 Chrome 钱包已签名的原生币备款，绝不提供签任意消息或交易的接口。

买家验包、社区签单、原退款权限、领款回执、三项费用及锁款报价均由
Market.transfer 和 Market._lock 先行核实。这里只处理备款，不替买家锁款。
"""
import json
import re
import sqlite3

from xchain import CScript, Transaction, TxOutput, p2pqh, verify
from xchain.protocol import Record
from xchain.protocol.audit import dust_threshold
from xchain.transaction import FINAL
from team_funds import _rate
from terms import HASHES, MarketError, commitment, hashes, require
from wallet_summary import COINBASE_MATURITY

_FEE = 50000


def _decode(data):
    raw, tid = data['raw'], data['txId']
    require(type(raw) is str and 0 < len(raw) <= 32000 and len(raw) % 2 == 0
            and re.fullmatch('[0-9a-f]+',raw) and type(tid) is str and re.fullmatch('[0-9a-f]{64}',tid),
            '插件备款交易编码或长度无效')
    try:
        tx = Transaction.parse(bytes.fromhex(raw))
    except (ValueError, TypeError, OverflowError):
        raise MarketError('插件备款仅支持规范的普通原生币交易') from None
    require(tx.serialize().hex()==raw and tx.txid==tid and tx.version==2 and not tx.locktime
            and not tx.expiry and 1<=len(tx.inputs)<=4 and len(tx.outputs) in (2,3),
            '插件备款交易编号、格式或输入输出数量不符')
    return tx


def _sources(funds, tx):
    """检查已确认来源及所有输入的 ALL|FORKID 签名，不接受页面提供的余额或找零。"""
    sender, prev = None, []
    for n, item in enumerate(tx.inputs):
        unlock = item.script
        sig, pub = unlock[3:2424], unlock[2427:]
        require(item.sequence==FINAL and len(unlock)==3740 and sig[-1]==0x41 and pub[0]==1
                and unlock==CScript([sig,pub]) and (sender is None or sender==pub),
                '备款必须由同一普通地址按原生币格式签名')
        sender = pub
        source = funds.chain.tx(item.txid)
        evidence = funds.chain.index.output_evidence(item.txid,item.vout)
        require(source and source.txid==item.txid and item.vout<len(source.outputs)
                and evidence['status']=='unspent', '备款来源未确认或已经花费')
        if (source.inputs[0].txid,source.inputs[0].vout)==('00'*32,0xffffffff):
            require(funds.chain.height+1-evidence['source_height'] >= COINBASE_MATURITY,
                    '备款来源尚未成熟')
        coin = source.outputs[item.vout]
        require(coin.script==p2pqh(pub) and verify(pub,tx.sighash(n, coin),sig,'xctest2'),
                '插件备款签名或普通币来源不匹配')
        prev.append(coin)
    return tuple(prev)


def _validate(funds, tx, expected, note, again, pool):
    require(tx.outputs[0]==expected and tx.outputs[-1]==TxOutput(0,note.script),
            '备款收款账户、金额或成交摘要不符')
    prev = _sources(funds,tx)
    if len(tx.outputs)==3:
        change = tx.outputs[1]
        require(change.script==prev[0].script and change.amount>=dust_threshold(change,1000),
                '插件找零必须原址返回且不低于网络最小金额')
    try:
        fee = tx.fee(prev)
    except ValueError:
        raise MarketError('插件备款输入金额不足或超限') from None
    require(fee==_FEE and fee*1000 >= len(tx.serialize())*_rate(funds.client),
            '插件备款手续费与报价或当前中继费率不符')
    points = tuple((i.txid,i.vout) for i in tx.inputs)
    reserved = funds._held()
    ours = set(map(tuple,funds.db.execute('SELECT parent,n FROM team_inputs WHERE id=?',(tx.txid,))))
    require((ours==set(points) if again else not reserved.intersection(points))
            and funds.client.get_outputs(points,include_mempool=False)==prev
            and funds.client.get_outputs(points,include_mempool=True)==prev,
            '备款输入已预留、待核实或不可用')
    funds._preflight(tx,pool)


def _record(funds, oid, tx, ref, again):
    # 输入、原文、订单映射同一事务落盘。任何冲突都发生在广播前。
    db = funds.db
    try:
        with db:
            db.execute('BEGIN IMMEDIATE')
            require(db.execute('SELECT 1 FROM orders WHERE id=? AND cancelled=0 AND opened=0',
                               (oid,)).fetchone() and not db.execute(
                'SELECT 1 FROM rc_sent WHERE ref=?',(oid,)).fetchone(), '订单已取消或已锁款')
            if again:
                require(db.execute("""SELECT 1 FROM order_funding f JOIN team_extension e ON e.oid=f.id
                    JOIN team_transfers t ON t.id=e.txid WHERE f.id=? AND f.txid=e.txid AND f.vout=0
                    AND t.id=? AND t.owner=? AND t.ref=? AND t.purpose='lock' AND t.raw=?""",
                    (oid,tx.txid,funds.plain,ref,tx.serialize())).fetchone(), '只允许重交原签名备款')
                return
            db.execute("INSERT INTO team_transfers VALUES (?,?,'lock',?,?)",
                       (tx.txid,funds.plain,ref,tx.serialize()))
            db.executemany('INSERT INTO team_inputs VALUES (?,?,?)',
                           ((i.txid,i.vout,tx.txid) for i in tx.inputs))
            db.execute('INSERT INTO team_extension VALUES (?,?)',(tx.txid,oid))
            db.execute('INSERT INTO order_funding VALUES (?,?,0)',(oid,tx.txid))
    except sqlite3.IntegrityError:
        raise MarketError('此订单或输入已有备款记录，请核对原交易') from None


def accept(market, order, data):
    """仅供受信任 Market 在同一链锁内调用。"""
    oid, did = order['id'], order['buyer']
    funds = market.team_funds[did]
    quote = data['action']=='extensionQuote'
    keys = {'action','tradeId','actor',*HASHES}
    require(set(data)==(keys if quote else keys|{'raw','txId'}) and data['actor']==did
            and data['tradeId']==oid and data['action'] in ('extensionQuote','extensionFund'),
            '插件备款请求字段无效')
    require(order.get('anchor')=='funding/1' and order.get('separateFunding') is False
            and order['network']=='xctest2' and funds.wallet.supports_data and funds.fee==_FEE
            and funds.account.lock.hex()==order['payerLock']
            and all(order[k]==str(_FEE) for k in ('fundingFee','lockFee','settleFee')),
            '此订单的付款条件与插件不兼容')
    # 扩展确认页仅承诺原买家可申请退款且本金退回本单市场账户。
    require(order['refundLock']==order['payerLock'] and order['refundKey']==order['payerKey']
            and order['refundController']==order['payerKey'], '插件仅支持原买家签退至本单市场账户')
    funds._verify_owner()
    note = Record.data_hash(commitment('order',order))
    expected = TxOutput(int(order['amount'])+2*_FEE, funds.account.lock)
    ref = note.body.hex()
    saved = market.db.execute('SELECT txid,vout FROM order_funding WHERE id=?',(oid,)).fetchone()
    entry = market.db.execute("""SELECT t.id,t.raw,e.oid FROM team_transfers t
        LEFT JOIN team_extension e ON e.txid=t.id
        WHERE t.owner=? AND t.purpose='lock' AND t.ref=?""",(funds.plain,ref)).fetchone()
    again = saved is not None
    if again or entry:
        require(not quote and saved and entry and saved[0]==entry[0] and saved[1]==0 and entry[2]==oid
                and entry[1].hex()==data['raw'] and saved[0]==data['txId'],
                '原订单已有备款，禁止更换输入、付款方式或再次扣费')
    if quote:
        return dict(status='ordered',proposal=dict(
            version=1, network='xctest2', orderId=oid, buyer=did, marketAddress=funds.market_address,
            termsHash=commitment('order',order).hex(), price=order['amount'], fundingFee=str(_FEE),
            lockFee=str(_FEE), settleFee=str(_FEE)))
    tx = _decode(data)
    pool = set(funds.client.call('getrawmempool'))
    status = funds._status(tx,pool)
    result = dict(status='fundingPending',txId=tx.txid)
    if again and status in ('confirmed','pending'):
        funds._stable(pool)
        return result
    require(status=='unknown','备款交易已存在或来源冲突，请核对原记录')
    _validate(funds,tx,expected,note,again,pool)
    _record(funds,oid,tx,ref,again)
    if funds._broadcast(tx)['status']=='unknown':
        # 只有原始字节能再次提交。锁款动作只认同一张 order_funding 记录。
        raise MarketError('插件备款广播结果未知，请到钱包核对原交易，勿再次付款')
    return result


def recoverable(funds, oid, tx):
    """只提示仍可重播的本单交易。付款地址属于插件，可以与本机钱包不同。"""
    row = funds.db.execute('SELECT cancelled FROM orders WHERE id=?',(oid,)).fetchone()
    if not row or row[0] or funds.chain.status(oid):
        return False
    points = tuple((i.txid,i.vout) for i in tx.inputs)
    utxos = funds.client.get_outputs(points,include_mempool=True)
    return len(utxos)==len(points) and all(utxos) and all(
        funds.chain.index.output_evidence(*point)['status']=='unspent' for point in points)


def retry(funds, oid, tx):
    require(funds.market and recoverable(funds,oid,tx), '原订单或备款输入已不可用，请核对')
    order = json.loads(funds.db.execute('SELECT body FROM orders WHERE id=?',(oid,)).fetchone()[0])
    did = order['buyer']
    require(funds.market.team_funds.get(did) is funds, '请使用原买家钱包核对交易')
    receipt = funds.market.transfer(did,dict(action='extensionFund', actor=did, tradeId=oid,
                                            raw=tx.serialize().hex(), txId=tx.txid, **hashes(order)))
    require(receipt['txId']==tx.txid, '重交原备款回执不符')
    return dict(txId=tx.txid,status='pending')
