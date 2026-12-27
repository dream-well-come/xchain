"""RC2 单网适配。宿主串行调用，读取前 sync。仅 DATA 允许留存原签名交易并重播。"""
import json
import sqlite3
from dataclasses import asdict, replace

from xchain import CScript, RPCError, Transaction, TxOutput, sha256
from xchain.protocol import Account, Coin, Grant, Payment, ProtocolIndex
from xchain.protocol.audit import payment_status
from terms import require

GENESIS = '514f3100cc9c337459762a37d658d8c646fadc1b9aa57a282ab6372f00f24d9e'


class TipChanged(RuntimeError):
    pass


def _encode(p):
    return json.dumps([p.block, p.claimant.hex(), p.refund_key.hex(), p.refund_lock.hex(),
                       p.secret_hash.hex(), [(out.amount, out.script.hex()) for out in p.payments],
                       p.fee, p.wait, p.margin])


def _decode(raw):
    h, claimant, buyer, refund, digest, outputs, fee, wait, margin = json.loads(raw)
    return Payment(h, bytes.fromhex(claimant), bytes.fromhex(buyer), bytes.fromhex(refund),
                   bytes.fromhex(digest), tuple(TxOutput(n, bytes.fromhex(s)) for n, s in outputs),
                   fee, wait, margin)


class Chain:
    def __init__(self, client, db_path, accounts):
        if client.network != 'xctest2' or client.genesis not in (None, GENESIS):
            raise ValueError('需要 xctest2 测试节点')
        client.genesis = GENESIS
        self.client, self.accounts = client, ()
        self.tip, self._terms, self._descriptors = None, {}, ()
        self.db = sqlite3.connect(db_path)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS rc_blocks(
              h INTEGER PRIMARY KEY, hash TEXT NOT NULL, parent TEXT, n INTEGER);
            CREATE TABLE IF NOT EXISTS rc_txs(
              id TEXT PRIMARY KEY, h INTEGER REFERENCES rc_blocks ON DELETE CASCADE,
              pos INTEGER, raw BLOB, UNIQUE(h,pos));
            CREATE TABLE IF NOT EXISTS rc_sent(
              ref TEXT PRIMARY KEY, id TEXT UNIQUE, intent TEXT, parent TEXT, vout INTEGER,
              payment TEXT, seen INTEGER DEFAULT 0);
            CREATE TABLE IF NOT EXISTS rc_data(id TEXT PRIMARY KEY, raw BLOB NOT NULL);
            CREATE TABLE IF NOT EXISTS rc_imports(ref TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL);
            CREATE TABLE IF NOT EXISTS rc_old_locks(
              id TEXT PRIMARY KEY, ref TEXT NOT NULL, payment TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS rc_descriptors(
              kind TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(kind,body));
            CREATE TABLE IF NOT EXISTS rc_claims(
              lock_id TEXT NOT NULL, id TEXT NOT NULL, h INTEGER, hash TEXT NOT NULL DEFAULT '',
              PRIMARY KEY(lock_id,id,hash));
        """)
        try:
            # 旧缓存缺少交易数及前块标识，首次同步时重新向节点取证，不动订单及签单。
            with self.db:
                self.db.execute('BEGIN IMMEDIATE')
                if 'parent' not in {r[1] for r in self.db.execute('PRAGMA table_info(rc_blocks)')}:
                    self.db.execute('ALTER TABLE rc_blocks ADD COLUMN parent TEXT')
                    self.db.execute('ALTER TABLE rc_blocks ADD COLUMN n INTEGER')
                    self.db.execute("""INSERT OR IGNORE INTO rc_claims
                        SELECT s.parent,s.id,t.h,coalesce(b.hash,'') FROM rc_sent s
                        LEFT JOIN rc_txs t ON t.id=s.id LEFT JOIN rc_blocks b USING(h)
                        WHERE s.ref LIKE 'claim/%' """)
            self.register_descriptors(accounts=accounts)
        except Exception:
            self.close()
            raise

    def close(self):
        self.db.close()

    def register_descriptors(self, *, accounts=(), grants=(), payments=()):
        """只接收公开条款。补充资料即重放，共享同一数据库的领款服务也能读到。"""
        items = [('account', json.dumps([a.keys, a.delay], default=bytes.hex)) for a in accounts]
        items.extend(('payment', _encode(p)) for p in payments)
        for grant in grants:
            require(type(grant) is Grant, '需要公开授权条款')
            items.append(('grant', json.dumps(asdict(grant), default=bytes.hex, sort_keys=True)))
        return self.sync(items)

    def sync(self, additions=()):
        try:
            return self._sync(additions)
        except RPCError as e:
            if e.code != 'tip-changed':
                raise
        except TipChanged:
            pass
        return self._sync(additions)

    def _sync(self, additions):
        """缓存只补读共同祖先后的完整区块。任何异常均回滚，不发布半个索引。"""
        rpc = self.client.call
        rules = self.client.rules()
        require(rules['network']=='xctest2' and rules['genesis']==GENESIS, '节点网络或创世块不符')
        height, tip = rules['next_height'] - 1, rules['tip']
        with self.db:
            sql = self.db.execute
            # 网关和领款进程可同时追块。先排队取得写锁，避免双方读完再升级时互锁。
            if not self.db.in_transaction:
                sql('BEGIN IMMEDIATE')
            added = self.db.executemany('INSERT OR IGNORE INTO rc_descriptors VALUES (?,?)', additions).rowcount
            for h, parent in sql('SELECT h,hash FROM rc_blocks WHERE h<=? AND n IS NOT NULL ORDER BY h DESC', (height,)):
                if parent == rpc('getblockhash', h):
                    break
            else:
                h, parent = 0, GENESIS
            sql('DELETE FROM rc_blocks WHERE h>?', (h,))
            for start in range(h+1, height+1, 256):
                for block in self.client.get_blocks(range(start, min(start+256, height+1))):
                    if (block['height'] != h+1 or block['previous_hash'] != parent or block['tip'] != tip
                            or block['network'] != 'xctest2' or block['genesis'] != GENESIS):
                        raise TipChanged('区块已变化，请重新同步')
                    h, key, txs = block['height'], block['block_hash'], block['transactions']
                    sql('INSERT INTO rc_blocks VALUES (?,?,?,?)', (h, key, parent, len(txs)))
                    for pos, tx in enumerate(txs):
                        sql('INSERT INTO rc_txs VALUES (?,?,?,?)', (tx.txid, h, pos, tx.serialize()))
                        sql('UPDATE rc_sent SET seen=1 WHERE id=? AND seen=0', (tx.txid,))
                    parent = key
            terms = dict(sql('SELECT id,payment FROM rc_sent WHERE payment IS NOT NULL '
                             'UNION ALL SELECT id,payment FROM rc_old_locks'))
            descriptors = tuple(map(tuple,sql('SELECT kind,body FROM rc_descriptors ORDER BY rowid')))
            changed = self.tip != tip or terms != self._terms or descriptors != self._descriptors
            if changed:
                index, accounts = self._replay(terms, descriptors)
                if height and index.tip != (height,tip):
                    raise TipChanged('索引未追上当前区块')
                # 保留已见过的领取事实，撤块后不能推断领取材料已收回。
                for tid, state in index.payments.items():
                    out = index.output_evidence(tid, 0)
                    if not out['spender']:
                        continue
                    sql('UPDATE rc_sent SET seen=2 WHERE payment IS NOT NULL AND seen!=2 '
                        'AND (id=? OR ref=(SELECT ref FROM rc_old_locks WHERE id=?))',(tid,tid))
                    if state=='claimed':
                        sql('DELETE FROM rc_claims WHERE id=? AND h IS NULL',(out['spender'],))
                        sql('INSERT OR IGNORE INTO rc_claims VALUES (?,?,?,?)',
                            (tid,out['spender'],out['spent_height'],out['spent_hash']))
            if h != height or parent != tip or rpc('getbestblockhash') != tip:
                raise TipChanged('链尖已变化，请重新同步')
        if changed:
            self.tip, self.height, self._terms = tip, height, terms
            self.index, self.accounts, self._descriptors = index, accounts, descriptors
            self._accepted = {e['txid'] for events in index.identity_history.values() for e in events
                              if e['phase']=='publish' and e['accepted']}
        return added

    def _replay(self, terms, descriptors):
        accounts, grants, payments = [], [], list(map(_decode, terms.values()))
        for kind, raw in descriptors:
            if kind=='account':
                keys, delay = json.loads(raw)
                accounts.append(Account(tuple(map(bytes.fromhex,keys)), delay))
            elif kind=='payment':
                payments.append(_decode(raw))
            elif kind=='grant':
                grant=json.loads(raw)
                grants.append(Grant(**{k:bytes.fromhex(v) if isinstance(v,str) else v for k,v in grant.items()}))
            else:
                raise ValueError('未知公开条款')
        index = ProtocolIndex(complete=True, accounts=accounts, grants=grants, payments=payments)
        sql = self.db.execute
        for h, key, parent, size in sql('SELECT h,hash,parent,n FROM rc_blocks ORDER BY h'):
            txs = []
            for txid, pos, raw in sql('SELECT id,pos,raw FROM rc_txs WHERE h=? ORDER BY pos', (h,)):
                tx = Transaction.parse(raw)
                if tx.txid != txid or tx.serialize() != raw or pos != len(txs):
                    raise ValueError('交易字节、顺序与编号不一致')
                txs.append(tx)
            require(len(txs)==size and (h!=1 or parent==GENESIS), '区块缓存不完整')
            index.connect_block(h,key,txs,parent,network='xctest2')
        return index, tuple(accounts)

    def accepted_record(self, txid):
        return self.index.records.get(txid) if txid in self._accepted else None

    def claim_history(self, ref):
        """历史领取及可能已发布的尝试。绝不从已撤销的分支取回秘密。"""
        return [dict(r) for r in self.db.execute("""
            SELECT id AS txId,lock_id AS lockTxId,h AS height,NULLIF(hash,'') AS blockHash
            FROM rc_claims WHERE lock_id IN (SELECT id FROM rc_sent WHERE ref=?
              UNION SELECT id FROM rc_old_locks WHERE ref=?) ORDER BY rowid""",(ref,ref))]

    def _sent(self, ref):
        row = self.db.execute('SELECT * FROM rc_sent WHERE ref=?', (ref,)).fetchone()
        if row and row['payment']:
            # 重签仅允许同一输入。再遇分叉时，以当前有效链上的实际版本为准。
            prior = self.db.execute('SELECT id,payment FROM rc_old_locks JOIN rc_txs USING(id) '
                                    'WHERE ref=?', (ref,)).fetchone()
            if prior:
                return dict(row,id=prior['id'],payment=prior['payment'])
        return row

    def tx(self, txid):
        row = self.db.execute('SELECT raw FROM rc_txs WHERE id=?', (txid,)).fetchone()
        return Transaction.parse(row[0]) if row else None

    def payment(self, ref):
        row = self._sent(ref)
        return _decode(row['payment']) if row and row['payment'] else None

    def funding(self, ref):
        row = self._sent(ref)
        source = self.tx(row['parent']) if row else None
        return Coin.at(source, row['vout']) if source else None

    def _position(self, txid, status):
        row = self.db.execute('SELECT h,pos,hash FROM rc_txs JOIN rc_blocks USING(h) WHERE id=?',
                              (txid,)).fetchone()
        if row:
            return dict(status=status, txId=txid, height=row['h'], index=row['pos'], blockHash=row['hash'])

    def status(self, ref):
        row = self._sent(ref)
        if not row:
            # 外部挂单只记关联，不占用钱包凭证，不存重播材料。撤块后保留关联供对账。
            if ref.startswith('data/'):
                imported = self.db.execute('SELECT id FROM rc_imports WHERE ref=?', (ref,)).fetchone()
                if imported:
                    return self._position(imported[0], 'confirmed') or dict(
                        status='detached', txId=imported[0], external=True)
            return None
        txid = row['id']
        active = self._position(txid, 'confirmed')
        if active:
            return active
        state = 'detached' if row['seen'] else 'unknown'
        if txid in self.client.call('getrawmempool'):
            state = 'pending'
        elif row['payment'] and row['seen']!=2 and self.height >= _decode(row['payment']).block:
            # 当前锁已过唯一有效高度，原资金在有效链未花且池中没有冲突，才允许本人重签。
            coin = self.funding(ref)
            if (coin and not self.claim_history(ref)
                    and self.index.output_evidence(coin.txid,coin.vout)['status']=='unspent'
                    and not self.db.execute('SELECT 1 FROM rc_sent WHERE parent=? AND vout=0 '
                                             'OR parent IN (SELECT id FROM rc_old_locks WHERE ref=?)',
                                             (txid,ref)).fetchone()
                    and self.client.get_output(coin.txid, coin.vout) == coin.prevout
                    and self.client.call('getbestblockhash') == self.tip):
                state = 'expired'
        return dict(status=state, txId=txid)

    def settlement(self, lock_txid):
        out = self.index.output_evidence(lock_txid,0)
        if out['spender'] and lock_txid in self.index.payments:
            status = self.index.payments[lock_txid]
            if lock_txid in self.index.missing or out['spender'] in self.index.missing:
                status = 'unknown'
            return self._position(out['spender'], status)

    def secret(self, lock_txid):
        result = self.settlement(lock_txid)
        if lock_txid not in self._terms or not result or result['status'] != 'claimed':
            return None
        p = _decode(self._terms[lock_txid])
        script = self.tx(result['txId']).inputs[0].script
        tail = CScript([1, p.redeem])
        secret = script[:-len(tail)][-32:]
        if not script.endswith(CScript([secret]) + tail) or sha256(secret) != p.secret_hash:
            raise ValueError('领取材料与原锁不符')
        return secret

    def retry_data(self, ref, credential, note):
        """只重播本人已签的同一笔 DATA，不补签、不更换凭证或费用输入。"""
        prior = self.status(ref)
        if prior['status'] in ('confirmed','pending'):
            return prior
        require(not prior.get('external'), '外部挂单已撤块，请由原发布方核对')
        saved = self.db.execute('SELECT raw FROM rc_data WHERE id=?',(prior['txId'],)).fetchone()
        require(saved, '缺少原签名交易，请先核对原发布记录')
        tx = Transaction.parse(saved[0])
        require(tx.txid==prior['txId'] and len(tx.inputs)==2
                and (tx.inputs[0].txid,tx.inputs[0].vout)==(credential.txid,credential.vout)
                and tx.outputs==(credential.prevout,TxOutput(0,note.script)), '发布凭证或记录已变，请先对账')
        points = [(i.txid,i.vout) for i in tx.inputs]
        outputs = self.client.get_outputs(points)
        require(len(outputs)==len(points), '发布凭证或费用输入查询不完整')
        for prev, actual in zip(tx.inputs,outputs):
            source = self.tx(prev.txid)
            require(source and self.index.output_evidence(prev.txid,prev.vout)['status']=='unspent'
                    and actual==source.outputs[prev.vout],
                    '发布凭证或费用输入不可用，请先核对原交易')
        require(self.client.preflight(tx).get('allowed') and self.client.call('getbestblockhash')==self.tip,
                '当前不能重发，请刷新核对')
        self.client.broadcast(tx)
        return self.status(ref)

    def submit(self, ref, tx, payment=None, *, retry_spend=False, publication=False, claim=False):
        """签字随机性不影响业务幂等。广播时即使发生超时，也能按原交易号对账。"""
        if not isinstance(ref, str) or not ref:
            raise ValueError('缺少提交编号')
        anchor = self.tip
        self.sync()
        require(anchor==self.tip, '链尖已变化，请重新同步并确认')
        intent = replace(tx, inputs=tuple(replace(i, script=b'') for i in tx.inputs)).txid
        old = self._sent(ref)
        prev = tx.inputs[0]
        if old:
            if old['intent'] == intent:
                if not retry_spend:
                    return old['id']
            else:
                prior = self.payment(ref)
                if not (payment and prior and self.status(ref)['status'] == 'expired'
                        and replace(payment, block=prior.block) == prior
                        and (prev.txid, prev.vout) == (old['parent'], old['vout'])):
                    raise ValueError('该编号已提交，不能重复支付或更换条款')
        if payment and not payment.accepts(tx, self.height+1):
            raise ValueError('锁款条款或指定块不匹配')
        with self.db:
            if old:
                if payment:
                    self.db.execute('INSERT INTO rc_old_locks VALUES (?,?,?)', (old['id'], ref, old['payment']))
                self.db.execute('DELETE FROM rc_sent WHERE ref=?', (ref,))
            self.db.execute('INSERT INTO rc_sent(ref,id,intent,parent,vout,payment) VALUES (?,?,?,?,?,?)',
                            (ref, tx.txid, intent, prev.txid, prev.vout, _encode(payment) if payment else None))
            test = self.client.preflight(tx)
            if not test['allowed']:
                raise ValueError(test.get('reject-reason', '节点预检未通过'))
            require(self.client.call('getbestblockhash')==anchor, '链尖已变化，请重新同步并确认')
            if claim:
                self.db.execute('INSERT OR IGNORE INTO rc_claims(lock_id,id) VALUES (?,?)',(prev.txid,tx.txid))
            if publication:
                self.db.execute('INSERT INTO rc_data VALUES (?,?)', (tx.txid, tx.serialize()))
        # 预检和登记成功后才广播。领款、退款、锁款不缓存未上链交易原文。
        return self.client.broadcast(tx)

    def lock(self, ref, payment, funding, buyer, fee, account, *, expected_tip=None):
        # 付款输入受付款人账户控制。签退者、退款地址与付款人可以不同。
        self.sync()
        require(expected_tip is None or expected_tip==self.tip, '签约核验后链尖已变化，请重新核对')
        funding.require(account.lock,payment.value+fee)
        require(sha256(buyer.pubkey)==account.keys[0], '签字人不属于付款账户')
        old = self._sent(ref)
        if old:
            prior = self.payment(ref)
            require(prior and funding==self.funding(ref) and replace(payment,block=prior.block)==prior,
                    '原资金或锁款条款不符')
            if payment==prior:
                return old['id']
            require(self.status(ref)['status']=='expired', '原锁款尚未核清')
        require(payment.block==self.height+1 and self.index.output_evidence(funding.txid,funding.vout)['status']=='unspent'
                and self.tx(funding.txid).outputs[funding.vout]==funding.prevout
                and self.client.get_output(funding.txid,funding.vout)==funding.prevout
                and self.client.call('getbestblockhash')==self.tip, '付款输入不可用或链尖已变化')
        tx = payment.create(funding, buyer, fee, account=account)
        return self.submit(ref, tx, payment)

    def _spend(self, ref, lock_ref, signer, secret):
        self.sync()
        status, p = self.status(lock_ref), self.payment(lock_ref)
        if not p or status['status'] != 'confirmed':
            raise ValueError('尚未确认有效锁款')
        lock_id = status['txId']
        old = self.status(ref)
        if old and old['status'] in ('pending','confirmed'):
            require(self._sent(ref)['parent']==lock_id, '该结算编号已被其他订单占用')
            return old['txId']
        lock = self.tx(lock_id)
        source = self.funding(lock_ref)
        if not source or not p.accepts(lock,status['height']) or self.index.payments.get(lock_id) != 'locked':
            raise ValueError('锁款不符或已结算')
        h = self.height+1
        audit = payment_status(self.client,self.index,p,lock,source)
        require(audit['state'] in ('waiting','claim-window','refund-window'), '资金来源、原锁或结算状态待核对')
        if secret is None:
            if h <= p.deadline:
                raise ValueError('尚未到退款高度')
            tx = p.refund(Coin.at(lock), signer)
        else:
            if not p.block+p.wait <= h <= p.deadline:
                raise ValueError('当前不在领取窗口')
            tx = p.claim(Coin.at(lock), signer, secret)
        # 撤块或未入池的结算只重签同一未花费锁，永不重扣买家资金。
        return self.submit(ref, tx, retry_spend=True, claim=secret is not None)

    def claim(self, ref, lock_ref, operator, secret):
        if not isinstance(secret, bytes):
            raise ValueError('缺少领取材料')
        return self._spend(ref, lock_ref, operator, secret)

    def refund(self, ref, lock_ref, buyer):
        return self._spend(ref, lock_ref, buyer, None)
