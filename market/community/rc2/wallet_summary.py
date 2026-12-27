"""隔离链当前身份的收款脚本余额。只核对公开输出，不调用签名或按需备款。"""
from xchain import Transaction, address_script, script_address
from terms import require


# 对应 xChain RC2 的 consensus/consensus.h。下一块允许花费时计入。
COINBASE_MATURITY = 100


def _reservations(db):
    # 签字取消后可重用原备款。明确取消订单才释放，旧记录可能只留在 rc_sent。
    points = set(map(tuple, db.execute("""
        SELECT f.txid,f.vout FROM order_funding f LEFT JOIN orders o ON o.id=f.id
        WHERE o.cancelled IS NOT 1
        UNION
        SELECT s.parent,s.vout FROM rc_sent s LEFT JOIN orders o ON o.id=s.ref
        WHERE s.payment IS NOT NULL AND o.cancelled IS NOT 1
    """)))
    # 已签名、可重播的 DATA 手续费输入即使暂时离池也不可重复使用。
    for txid, raw in db.execute("""
        SELECT d.id,d.raw FROM rc_data d LEFT JOIN rc_txs t ON t.id=d.id WHERE t.id IS NULL
    """):
        tx = Transaction.parse(raw)
        require(tx.txid == txid and len(tx.inputs) == 2, '发布备款记录异常')
        fee = tx.inputs[1]
        points.add((fee.txid, fee.vout))
    return points


def _confirmed(chain, script):
    # 缓存只含有效分支。字节匹配仅作预筛，核对完整输出脚本与 SDK 花费证据。
    candidates = {}
    for txid, h, raw in chain.db.execute('SELECT id,h,raw FROM rc_txs WHERE instr(raw,?)>0', (script,)):
        tx = Transaction.parse(raw)
        require(tx.txid == txid, '交易缓存不一致')
        first = tx.inputs[0]
        if ((first.txid, first.vout) == ('00'*32, 0xffffffff)
                and chain.height + 1 - h < COINBASE_MATURITY):
            continue
        for n, out in enumerate(tx.outputs):
            if not out.amount or out.script != script:
                continue
            evidence = chain.index.output_evidence(txid, n)
            require(evidence['status'] in ('unspent', 'spent'), '收款输出待核实')
            if evidence['status'] == 'unspent':
                candidates[txid, n] = out
    return candidates


def isolated_summary(market, did, *, synced=False):
    """available 与 reserved 均为已确认、已成熟且含交易池视图仍未花费的聪数，彼此不重叠。"""
    require(did in market.wallets, '身份不可用')
    chain = market.chain
    if not synced:
        chain.sync()
    require(chain.index.complete and chain.index.tip == (chain.height, chain.tip), '链上记录不完整')
    require(market._identity(did)[0] == 'active', '当前身份待核实')
    account = market.wallets[did].account
    address = script_address(account.redeem, 'xctest2')
    require(address_script(address, 'xctest2') == account.lock, '收款脚本不一致')

    candidates = _confirmed(chain, account.lock)
    available = reserved = 0
    if candidates:
        held = _reservations(chain.db)
        client = chain.client
        points = tuple(candidates)
        pool = set(client.call('getrawmempool'))
        confirmed = client.get_outputs(points, include_mempool=False)
        current = client.get_outputs(points, include_mempool=True)
        require(len(confirmed) == len(current) == len(points), '收款输出查询不完整')
        for point, original, live in zip(points, confirmed, current):
            require(original == candidates[point] and live in (None, original), '收款输出不一致')
            if live is None:  # 已有交易池支出，不能再用。
                continue
            if point in held:
                reserved += live.amount
            else:
                available += live.amount
        require(pool == set(client.call('getrawmempool')), '交易池已变化')
    require(chain.client.call('getbestblockhash') == chain.tip, '链尖已变化')
    return dict(mode='isolated', height=chain.height, did=did, address=address,
                available=str(available), reserved=str(reserved))
