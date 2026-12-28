"""xctest2 原生币钱包。仅由已验证身份的宿主在同一 Chain 写锁内调用。

收款、找零均使用签名器的普通地址，市场收款和退款使用同一支出键的账户锁。
报价、账簿和签名一律用整数聪。宿主负责检查团队链锚点、授权与二次确认。
"""
import json
import re
from collections import defaultdict
from dataclasses import replace
from decimal import Decimal

from xchain import COIN, CScript, Transaction, TxOutput, address, address_script, p2pqh, script_address, sha256
from xchain.protocol import Coin, Record
from xchain.protocol.audit import dust_threshold
from xchain.protocol.common import sig_pair
from xchain.protocol.records import DATA
from xchain.transaction import MAX_MONEY
from terms import MarketError, commitment, hashes, identity_state, require
from wallet_summary import _confirmed, _reservations


class _SnapshotChanged(MarketError):
    """钱包读数前后的交易池或链尖不一致。"""


class FundingPending(MarketError):
    """身份和 DATA 交易只允许已确认的费用输入，宿主应等待下一块后再继续。"""
    def __init__(self, txid):
        self.txid = txid
        super().__init__('备款已提交，请在链上确认后继续原操作。备款交易号 ' + txid)


def _tx(raw, tid):
    tx = Transaction.parse(raw)
    require(tx.txid == tid, '钱包记录与交易编号不符，请先核账')
    return tx


def _number(value):
    require(isinstance(value, str) and re.fullmatch('[1-9][0-9]{0,15}', value)
            and int(value) <= MAX_MONEY, '请输入有效的测试币金额，最多 8 位小数')
    return int(value)


def _rate(client):
    rates = [Decimal(str(client.call(rpc)[key])) * COIN for rpc, key in (
        ('getnetworkinfo', 'relayfee'), ('getmempoolinfo', 'mempoolminfee'))]
    require(all(v.is_finite() and v == int(v) and 0 <= v <= 100000 for v in rates),
            '节点费率异常，请重新核对')
    return max(1000, *map(int, rates))


class Funds:
    market = None

    def __init__(self, chain, wallet, fee=50000):
        require(type(fee) is int and 0 < fee <= MAX_MONEY, '钱包备款费用无效')
        self.chain, self.wallet, self.fee = chain, wallet, fee
        self.db, self.client = chain.db, chain.client
        self.account = wallet.account
        self._verify_owner()
        self.address = address(wallet.signer.pubkey)
        self.market_address = script_address(self.account.redeem)
        self.plain = p2pqh(wallet.signer.pubkey)
        self.scripts = (self.plain, self.account.lock)
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS team_transfers(
                id TEXT PRIMARY KEY, owner BLOB NOT NULL, purpose TEXT NOT NULL,
                ref TEXT NOT NULL, raw BLOB NOT NULL, UNIQUE(owner,purpose,ref));
            CREATE TABLE IF NOT EXISTS team_inputs(
                parent TEXT NOT NULL, n INTEGER NOT NULL,
                id TEXT NOT NULL REFERENCES team_transfers(id), PRIMARY KEY(parent,n));
            CREATE TABLE IF NOT EXISTS team_extension(
                txid TEXT PRIMARY KEY REFERENCES team_transfers(id), oid TEXT UNIQUE NOT NULL);
        """)
        wallet.fund, wallet.funding_fee, wallet.supports_data = self.fund, fee, True

    def _verify_owner(self):
        require(self.wallet.account == self.account and self.wallet.signer
                and sha256(self.wallet.signer.pubkey) == self.account.keys[0],
                '钱包支出密钥与社区账户不匹配')

    def _sync(self):
        self._verify_owner()
        self.chain.sync()
        require(self.chain.index.complete and self.chain.index.tip == (self.chain.height, self.chain.tip),
                '链上记录不完整，请等待同步')

    def _stable(self, pool):
        if (set(self.client.call('getrawmempool')) != pool
                or self.client.call('getbestblockhash') != self.chain.tip):
            raise _SnapshotChanged('交易池或链尖已变化，请刷新')

    def _held(self):
        # 身份登记可发生在创建市场表之前。尚未确认或离池的原交易不得再次拆币。
        market = self.db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='orders'").fetchone()
        held = _reservations(self.db) if market else set()
        held.update(map(tuple, self.db.execute("""
            SELECT parent,vout FROM rc_sent WHERE ref LIKE 'register/%'
            UNION SELECT parent,n FROM team_inputs""")))
        # 应用在广播成功、写入 order_funding 前崩溃时也要保留已经绑定摘要的输出。
        if market:
            orphan = dict(self.db.execute("""
                SELECT t.ref,t.id FROM team_transfers t LEFT JOIN order_funding f ON f.txid=t.id
                WHERE t.purpose='lock' AND t.owner=? AND f.id IS NULL""", (self.plain,)))
            if orphan:
                # 拆币广播后回执丢失，并在钱包核账前取消了原订单。只按原签单摘要
                # 认领属于本钱包的已确认自转余额，绝不释放离池原交易的输入。
                from market import _signed
                for (raw,) in self.db.execute("SELECT body FROM orders WHERE cancelled=1"):
                    order = json.loads(raw)
                    if order.get('payerLock') == self.account.lock.hex():
                        note = Record.data_hash(commitment('order', _signed(order)))
                        orphan.pop(note.body.hex(), None)
                held.update((tid, 0) for tid in orphan.values())
        return held

    def _outputs(self):
        pool = set(self.client.call('getrawmempool'))
        found = {p: out for script in self.scripts for p, out in _confirmed(self.chain, script).items()}
        points = tuple(found)
        base = self.client.get_outputs(points, include_mempool=False)
        live = self.client.get_outputs(points, include_mempool=True)
        require(len(base) == len(live) == len(points), '钱包输出查询不完整')
        ready, reserved = {}, {}
        held = self._held()
        for p, confirmed, current in zip(points, base, live):
            require(confirmed == found[p] and current in (None, confirmed), '钱包输出与有效链不符')
            if current is not None:
                (reserved if p in held else ready)[p] = Coin(*p, current)
        self._stable(pool)
        return ready, reserved, pool

    def _activity(self, pool):
        # CTOR 允许区块中子交易排在父交易之前，先收集所有入账，再按花费证据计算净额。
        changes, positions, owned = defaultdict(int), {}, {}
        for tid, h, pos, raw in self.db.execute(
                'SELECT id,h,pos,raw FROM rc_txs WHERE instr(raw,?) OR instr(raw,?)', self.scripts):
            for n, out in enumerate(_tx(raw, tid).outputs):
                if out.script not in self.scripts or not out.amount:
                    continue
                changes[tid] += out.amount
                positions[tid] = (h, pos)
                owned[tid, n] = out.amount
                spent = self.chain.index.output_evidence(tid, n)['spender']
                if spent:
                    changes[spent] -= out.amount
                    if spent not in positions:
                        positions[spent] = tuple(self.db.execute(
                            'SELECT h,pos FROM rc_txs WHERE id=?', (spent,)).fetchone())

        spent_pool, pending, debit_points = set(), {}, {}
        for tid in sorted(pool):
            tx = _tx(bytes.fromhex(self.client.call('getrawtransaction', tid, False)), tid)
            positions[tid] = (self.chain.height + 1, 0)
            debit_points[tid] = [(i.txid, i.vout) for i in tx.inputs]
            spent_pool.update(debit_points[tid])
            for n, out in enumerate(tx.outputs):
                if out.script in self.scripts and out.amount:
                    pending[tid, n] = out.amount
                    changes[tid] += out.amount
        # 先登记池内交易，再解析支出，避免依赖节点的返回顺序。
        for tid, refs in debit_points.items():
            debit = sum(owned.get(p, 0) + pending.get(p, 0) for p in refs)
            if debit:
                changes[tid] -= debit
        rows = []
        for tid in sorted(changes, key=lambda t: (*positions[t], t), reverse=True)[:30]:
            h = None if tid in pool else positions[tid][0]
            rows.append(dict(txId=tid, amount=str(changes[tid]), height=h,
                             confirmations=self.chain.height + 1 - h if h else 0))
        return rows, sum(n for p, n in pending.items() if p not in spent_pool)

    def summary(self, did):
        self._sync()
        state, notice = identity_state(self.chain.index, did, self.account)
        require(state == 'active', notice)
        ready, reserved, pool = self._outputs()
        history, pending = self._activity(pool)
        totals = [sum(c.value for c in ready.values() if c.prevout.script == s) for s in self.scripts]
        unresolved = []
        for tid, purpose, raw, oid, ref in self.db.execute("""
            SELECT t.id,t.purpose,t.raw,e.oid,t.ref FROM team_transfers t LEFT JOIN rc_txs r ON r.id=t.id
            LEFT JOIN team_extension e ON e.txid=t.id
            WHERE t.owner=? AND r.id IS NULL ORDER BY t.rowid DESC""", (self.plain,)):
            if tid in pool:
                continue
            tx = _tx(raw, tid)
            if oid:
                # 插件付款地址与买家市场收款账户可不同。只展示本单重播入口，
                # 不将外部付款人的余额、找零或预留计入本机市场钱包。
                from extension_funds import recoverable
                ready_to_retry = recoverable(self, oid, tx)
            else:
                ready_to_retry = all((i.txid, i.vout) in reserved for i in tx.inputs)
                if ready_to_retry and purpose == 'lock':
                    ready_to_retry = self._local_order(tx,ref) is not None
            if ready_to_retry:
                unresolved.append(dict(txId=tid, purpose=purpose))
        self._stable(pool)
        return dict(mode='team', did=did, height=self.chain.height, address=self.address,
                    marketAddress=self.market_address, ordinary=str(totals[0]), market=str(totals[1]),
                    available=str(sum(totals)), pending=str(pending), history=history,
                    reserved=str(sum(c.value for c in reserved.values())), unresolved=unresolved)

    def _recipient(self, target):
        try:
            script = address_script(target, 'xctest2')
        except (TypeError, ValueError):
            raise MarketError('请核对 xctest2 收款地址与校验码') from None
        require(script not in self.scripts, '请使用另一钱包的收款地址')
        require(len(script) == 37 or any(a.lock == script for a in self.chain.accounts),
                '仅支持普通地址或本社区已知的市场收款地址')
        return script

    def _plan(self, ready, target, value, *, fixed=False, note=None):
        dest = TxOutput(value, target)
        require(value >= dust_threshold(dest, 1000), '转账金额低于网络最小输出')
        change = TxOutput(0, self.plain)
        dust = dust_threshold(change, 1000)
        rate, total, inputs, shapes = _rate(self.client), 0, [], []
        tail = (TxOutput(0, note.script),) if note else ()
        for coin in sorted(ready.values(), key=lambda c: (-c.value, c.txid, c.vout)):
            inputs.append(coin)
            total += coin.value
            require(total <= MAX_MONEY, '输入合计超出交易范围')
            proof = [bytes(2421), bytes(1313)]
            if coin.prevout.script == self.account.lock:
                proof += [0, self.account.redeem]
            shapes.append(replace(coin.input(), script=CScript(proof)))
            size = len(Transaction(shapes, (dest,) + tail).serialize())
            require(size + len(change.serialize()) <= 100000, '单笔输入过多，请分批转账')
            floor = (size * rate + 999) // 1000
            with_change = ((size + len(change.serialize())) * rate + 999) // 1000
            rest = total - value
            if fixed:
                require(self.fee >= floor, '备款费低于中继费，请重新核价')
                back = rest - self.fee
                if back < 0 or 0 < back < dust:
                    continue
                require(not back or self.fee >= with_change, '含找零的备款费低于中继费')
            else:
                if rest < floor:
                    continue
                back = rest - with_change if rest - with_change >= dust else 0
            outputs = (dest,) + ((TxOutput(back, self.plain),) if back else ()) + tail
            tx = Transaction(tuple(c.input() for c in inputs), outputs)
            return inputs, tx, rest - back, back
        raise MarketError('已确认可用余额不足，或找零低于网络最小输出，请核对待确认和已预留金额')

    def _quote(self, target, amount):
        self._sync()
        script, value = self._recipient(target), _number(amount)
        ready, _, pool = self._outputs()
        coins, tx, fee, back = self._plan(ready, script, value)
        details = dict(address=target.lower(), amount=amount, fee=str(fee),
                       change=str(back), total=str(value + fee))
        details['quoteId'] = commitment('wallet-quote', dict(
            sender=self.address, account=self.market_address, tx=tx.txid,
            inputs=[(c.value, c.prevout.script.hex()) for c in coins], quote=details)).hex()
        self._stable(pool)
        return details, coins, tx, pool

    def quote(self, address, amount):
        # 仅只读报价允许重新同步一次。send 直接调用 _quote，仍须核对原报价。
        for _ in range(2):
            try:
                return self._quote(address, amount)[0]
            except _SnapshotChanged:
                continue
        raise MarketError('链上状态持续变化，未能生成报价，尚未转账。请稍后重新核对。')

    def _preflight(self, tx, pool):
        test = self.client.preflight(tx)
        require(test.get('allowed') is True and test.get('txid') == tx.txid,
                '钱包预检未通过，请核实余额和最新网络费率')
        self._stable(pool)

    def _status(self, tx, pool):
        if self.chain.tx(tx.txid):
            return 'confirmed'
        if tx.txid in pool:
            return 'pending'
        if any(self.chain.index.output_evidence(i.txid, i.vout)['status'] == 'spent' for i in tx.inputs):
            return 'conflict'
        return 'unknown'

    def _broadcast(self, tx):
        try:
            require(self.client.broadcast(tx) == tx.txid, '广播回执不匹配')
        except Exception:
            # 超时可能发生在提交前或提交后。保留原签名和输入，禁止换输入或自动重签。
            return dict(txId=tx.txid, status='unknown')
        return dict(txId=tx.txid, status='pending')

    def _local_order(self, tx, ref, oid=None):
        """查找未取消且未提交锁款的原买家签单。旧库可能在广播后丢失映射。"""
        from market import _signed
        if not self.market:
            return None
        if oid is None:
            linked = self.db.execute('SELECT id FROM order_funding WHERE txid=?',(tx.txid,)).fetchone()
            if linked:
                oid = linked[0]
        for key, raw in self.db.execute("""
                SELECT o.id,o.body FROM orders o LEFT JOIN order_funding f ON f.id=o.id
                WHERE (? IS NULL OR o.id=?) AND o.cancelled=0 AND o.opened=0
                AND o.signature IS NOT NULL AND o.proof IS NOT NULL
                AND (f.id IS NULL OR (f.txid=? AND f.vout=0))
                AND NOT EXISTS (SELECT 1 FROM rc_sent s WHERE s.ref=o.id)""", (oid,oid,tx.txid)):
            order = _signed(json.loads(raw))
            if (key != order['id'] or order.get('payerLock') != self.account.lock.hex()
                    or self.market.team_funds.get(order['buyer']) is not self):
                continue
            note = Record.data_hash(commitment('order',order))
            amount = sum(int(order[k]) for k in ('amount','lockFee','settleFee'))
            if (ref == note.body.hex() and tx.outputs[-1] == TxOutput(0,note.script)
                    and tx.outputs[0] == TxOutput(amount,self.account.lock)):
                return order

    def _bind_local_order(self, tx, ref, oid):
        # 必须在写事务内再次检查。撤单后保留原输入以便核账，绝不为此订单重播。
        require(self._local_order(tx,ref,oid), '原订单已取消、已锁款或签单不符，停止备款')
        self.db.execute('INSERT INTO order_funding VALUES (?,?,0) ON CONFLICT(id) DO NOTHING',
                        (oid,tx.txid))

    def _sign(self, coins, tx, fee, pool, purpose, ref, *, order_id=None):
        self._verify_owner()
        require(tx.fee([c.prevout for c in coins]) == fee, '钱包手续费核算不符')
        self._stable(pool)
        signer = self.wallet.signer
        for n, coin in enumerate(coins):
            if coin.prevout.script == self.plain:
                tx = tx.sign(n, coin.prevout, signer)
            else:
                proof = sig_pair(tx, n, coin, self.account.redeem, signer, self.account.keys[0], 'xctest2')
                tx = tx.with_script(n, CScript(proof + [0, self.account.redeem]))
        self._preflight(tx, pool)
        # 原子登记所有已签输入。另一个请求即使通过了预检，也不能再次提交同一输入。
        with self.db:
            self.db.execute('INSERT INTO team_transfers VALUES (?,?,?,?,?)',
                            (tx.txid, self.plain, purpose, ref, tx.serialize()))
            self.db.executemany('INSERT INTO team_inputs VALUES (?,?,?)',
                                ((c.txid, c.vout, tx.txid) for c in coins))
            if order_id is not None:
                self._bind_local_order(tx, ref, order_id)
        return tx, self._broadcast(tx)

    def send(self, address, amount, quoteId):
        require(isinstance(quoteId, str) and re.fullmatch('[a-f0-9]{64}', quoteId), '请先核对报价')
        self._sync()
        row = self.db.execute("SELECT id,raw FROM team_transfers WHERE owner=? AND purpose='send' AND ref=?",
                              (self.plain, quoteId)).fetchone()
        if row:
            tx = _tx(row[1], row[0])
            require(tx.outputs[0] == TxOutput(_number(amount), self._recipient(address)), '原转账金额或收款方不符')
            pool = set(self.client.call('getrawmempool'))
            state = self._status(tx, pool)
            self._stable(pool)
            return dict(txId=tx.txid, status=state)
        details, coins, tx, pool = self._quote(address, amount)
        require(details['quoteId'] == quoteId, '报价已变化，请重新核对金额、收款方和手续费')
        return self._sign(coins, tx, int(details['fee']), pool, 'send', quoteId)[1]

    def retry(self, txid):
        """仅在原交易离池且全部原输入仍可用时，重播数据库中已签的完全相同字节。"""
        self._sync()
        require(isinstance(txid, str) and re.fullmatch('[0-9a-f]{64}', txid), '交易编号无效')
        row = self.db.execute('SELECT raw,purpose,ref FROM team_transfers WHERE owner=? AND id=?',
                              (self.plain, txid)).fetchone()
        require(row, '未找到本钱包的原始交易')
        tx = _tx(row[0], txid)
        _, held, pool = self._outputs()
        state = self._status(tx, pool)
        if state != 'unknown':
            return dict(txId=txid, status=state)
        external = self.db.execute('SELECT oid FROM team_extension WHERE txid=?', (txid,)).fetchone()
        if external:
            from extension_funds import retry
            return retry(self, external[0], tx)
        require(all((i.txid, i.vout) in held for i in tx.inputs), '原输入暂不可用，请核对交易状态')
        if row['purpose'] == 'lock':
            order = self._local_order(tx,row['ref'])
            require(order, '原订单已取消、已锁款或签单不符，停止重交')
            did, oid = order['buyer'], order['id']
            self.market.transfer(did,dict(action='verify',actor=did,tradeId=oid,**hashes(order)))
        self._preflight(tx, pool)
        if row['purpose'] == 'lock':
            with self.db:
                self.db.execute('BEGIN IMMEDIATE')
                self._bind_local_order(tx,row['ref'],oid)
        return self._broadcast(tx)

    def fund(self, value, purpose, note=None, *, order_id=None):
        require(type(value) is int and 0 < value <= MAX_MONEY and purpose in ('registration','publish','lock'),
                '备款用途或金额无效')
        require((purpose == 'lock' and type(note) is Record and note.kind == DATA and not note.parent)
                or (purpose != 'lock' and note is None), '备款缺少有效的成交条款摘要')
        require(order_id is None or (purpose == 'lock' and self.market), '订单备款未关联团队账户')
        self._sync()
        ready, _, pool = self._outputs()
        script = self.plain if purpose == 'registration' else self.account.lock
        out = TxOutput(value, script)
        if note:
            ref = note.body.hex()
            row = self.db.execute("SELECT id,raw FROM team_transfers WHERE owner=? AND purpose='lock' AND ref=?",
                                  (self.plain, ref)).fetchone()
            if row:
                prior = _tx(row[1], row[0])
                require(prior.outputs[0] == out and prior.outputs[-1] == TxOutput(0, note.script),
                        '原备款金额或存证不符')
                require(self._status(prior, pool) in ('confirmed', 'pending'),
                        '原备款状态未知，请先在钱包中核对原交易')
                return Coin.at(prior)
        else:
            exact = next((c for c in ready.values() if c.prevout == out), None)
            if exact:
                return exact
            for tid, raw in self.db.execute("""SELECT t.id,t.raw FROM team_transfers t
                    LEFT JOIN rc_txs r ON r.id=t.id WHERE t.owner=? AND t.purpose=? AND r.id IS NULL""",
                    (self.plain, purpose)):
                tx = _tx(raw, tid)
                if tx.outputs[0] == out:
                    require(tid in pool, '原备款状态未知，请先核账，仅可重交原交易')
                    raise FundingPending(tid)
        coins, tx, fee, _ = self._plan(ready, script, value, fixed=True, note=note)
        signed, result = self._sign(coins, tx, fee, pool, purpose, ref if note else tx.txid,
                                    order_id=order_id)
        require(result['status'] == 'pending', '备款广播结果未知，请先核对钱包，勿重复付款')
        if not note:
            raise FundingPending(signed.txid)
        return Coin.at(signed)
