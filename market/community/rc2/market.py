"""将社区意图映射为 RC2 交易。私有签字由接入钱包提供，数据库不保存钱包密钥。"""
import json
import re
import time
from dataclasses import dataclass
from uuid import uuid4
from decimal import Decimal
from xchain import COIN, TxOutput, sha256, verify
from xchain.protocol import CREDENTIAL, Coin, Record, Reference
from xchain.protocol.guard import IdentityClient
from xchain.protocol.audit import payment_quote
from xchain.transaction import MAX_MONEY
from custody import verified_key
from cloud import exchange as cloud_exchange
import listings as signed_listings
from terms import MarketError, Policy, approved, canonical, check_funding, check_terms, commitment, conditions, hashes, identity_state, require


PRIVATE_RESULT = ('analysis','inputFingerprint','inputReceived','resultFingerprint')


def _signed(order):
    """结果单签署请求和交接状态的整体承诺，不向领款服务转发买家分析文本或文件指纹。"""
    if order['delivery']!='result':
        return order
    public = dict(order)
    details = {k:public.pop(k) for k in PRIVATE_RESULT if k in public}
    public['resultTermsHash'] = sha256(canonical(details)).hex()
    return public


def _file_hash(value):
    return isinstance(value,str) and re.fullmatch('sha256:[0-9a-f]{64}',value)


def _listing_fields(record, sample):
    # 仅允许社区 prepare 生成的公开字段。外部 DATA 不可冒充编辑、评价、回复等记录。
    fields = {'type','seller','fingerprint','title','summary','level','tags','price','license','mode','delivery'}
    def text(value, limit):
        return isinstance(value,str) and value.strip() and len(value.encode('utf-16-le')) <= 2*limit
    require(isinstance(record,dict) and set(record) in (fields, fields|{'evidence'})
            and record['type']=='list' and record['level'] in ('raw','processed')
            and record['license'] in ('use','train','resell')
            and isinstance(record['fingerprint'],str)
            and re.fullmatch('(?:sha256|dataset-v1|stream-v1|link-v1):[0-9a-f]{64}',record['fingerprint'])
            and text(record['title'],80) and text(record['summary'],500)
            and ('evidence' not in record or text(record['evidence'],500))
            and isinstance(record['tags'],list) and len(record['tags'])<=8
            and all(text(tag,20) and not re.search('[,、]',tag) for tag in record['tags']),
            '挂单公开字段不符合 community/1 规范')
    if sample is not None:
        require(isinstance(sample,dict) and set(sample)=={'rate','unit','count','total','hash'}, '样本字段无效')
        rate,total,count=sample['rate'],sample['total'],sample['count']
        require(type(rate) in (int,float) and 0<rate<100 and round(rate*100)/100==rate
                and type(total) is int and 2<=total<=32*1024**2
                and type(count) is int and 0<count==total*round(rate*100)//10000
                and sample['unit'] in ('条','行','字符','字节') and isinstance(sample['hash'],str)
                and re.fullmatch('[0-9a-f]{64}',sample['hash']), '样本数量、单位或摘要无效')


@dataclass
class Wallet:
    name: str
    account: object
    signer: object       # 设备签名器，pubkey 和 sign(digest, network)
    fund: object         # fund(所需聪数, 'registration'|'publish'|'lock') -> Coin
    owner_did: str = ''  # 代理身份只可协助选单
    funding_fee: int | None = 0  # 买家另付的备款费，未知时禁止签字
    refund_key: bytes | None = None  # 签退方公钥哈希，默认本人
    refund_account: object = None  # 退款目的地，默认本人
    old_signers: tuple = ()  # 原单签字权限由受信钱包提供
    supports_data: bool = False  # 支持 fund(amount,'lock',note) 在备款末尾写入摘要

    def order_fee(self, policy, separate):
        if type(self.funding_fee) is not int or self.funding_fee<0:
            return None
        return self.funding_fee + (policy.fee if separate else 0)

    def route(self):
        destination = self.refund_account or self.account
        key = self.account.keys[0] if self.refund_key is None else self.refund_key
        require(isinstance(key,bytes) and len(key)==32, '签退权限无效')
        return dict(payerKey=self.account.keys[0].hex(), payerLock=self.account.lock.hex(),
                    refundKey=key.hex(), refundLock=destination.lock.hex(),
                    refundController=destination.keys[0].hex())

    def refund_signer(self, order):
        return next((s for s in (self.signer,*self.old_signers)
                     if s and sha256(s.pubkey).hex()==order['refundKey']),None)


def _budget(price, policy, fee, maximum):
    require(type(fee) is int and 0<=fee<=MAX_MONEY, '备款费未知或无效，暂不能付款')
    total = price + 2*policy.fee + fee
    require(total<=MAX_MONEY, '含费总额超出可结算范围')
    if maximum is not None:
        require(isinstance(maximum,str) and re.fullmatch('[1-9][0-9]{0,15}',maximum)
                and total<=int(maximum)<=MAX_MONEY, '超出含费上限或预算无效')


def _permissions(order):
    def label(value):
        return value[:10]+'…'+value[-8:]
    return dict(claimant='原领款方 '+label(order['claimant']),
                refundSigner='签退密钥 '+label(order['refundKey']),
                refundDestination='原地址 '+label(order['refundLock']),
                refundController='支出密钥 '+label(order.get('refundController',order['refundKey'])))


def register(chain, wallet, fee):
    ref = 'register/' + sha256(wallet.account.identity_lock).hex()
    chain.register_descriptors(accounts=(wallet.account,))
    status = chain.status(ref)
    if status:
        return status['txId']
    require(chain.height==0 or chain.index.check_identity(None,wallet.account,'register')['status']=='ok',
            '身份锁已被使用或证据待核，请核对登记历史')
    coin = wallet.fund(CREDENTIAL+fee, 'registration')
    chain.sync()
    tx = IdentityClient(chain.client,chain.index).register(wallet.account,coin,wallet.signer,fee,automatic=False)
    return chain.submit(ref,tx)


class Market:
    def __init__(self, chain, wallets, operator_key, hold, policy=Policy()):
        self.chain, self.db, self.wallets = chain, chain.db, wallets
        self.operator, self.hold, self.policy = operator_key, hold, policy
        require(all(sha256(operator_key) not in w.account.keys for w in wallets.values()),
                '领款服务必须使用独立密钥')
        policy.quote()
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS records(
              ref TEXT PRIMARY KEY, author TEXT, body BLOB, sample TEXT, published INTEGER);
            CREATE TABLE IF NOT EXISTS web_notes(
              ref TEXT PRIMARY KEY, author TEXT, body BLOB, sig BLOB);
            CREATE TABLE IF NOT EXISTS signed_listings(
              id TEXT PRIMARY KEY, ref TEXT, body BLOB, pubkey BLOB, signature BLOB, replaces TEXT UNIQUE);
            CREATE INDEX IF NOT EXISTS listing_request ON signed_listings(ref);
            CREATE TABLE IF NOT EXISTS order_funding(
              id TEXT PRIMARY KEY, txid TEXT NOT NULL, vout INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS cloud_orders(
              id TEXT PRIMARY KEY, receiver TEXT NOT NULL, draw INTEGER NOT NULL, package TEXT,
              revision INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE IF NOT EXISTS orders(
              id TEXT PRIMARY KEY, body BLOB, signature TEXT, proof TEXT,
              cancelled INTEGER DEFAULT 0, opened INTEGER DEFAULT 0);
        """)
        if 'issue' not in {r[1] for r in self.db.execute('PRAGMA table_info(orders)')}:
            with self.db:
                self.db.execute('ALTER TABLE orders ADD COLUMN issue INTEGER DEFAULT 0')
        if 'revision' not in {r[1] for r in self.db.execute('PRAGMA table_info(cloud_orders)')}:
            with self.db:
                self.db.execute('ALTER TABLE cloud_orders ADD COLUMN revision INTEGER NOT NULL DEFAULT 0')

    @property
    def team_funds(self):
        return getattr(self, '_team_funds', None)

    @team_funds.setter
    def team_funds(self, accounts):
        # 只有显式配置的团队宿主才能接受插件备款。原交易重播也需再过同一订单检查。
        for did, funds in accounts.items():
            require(did in self.wallets and funds.wallet is self.wallets[did] and funds.chain is self.chain,
                    '团队资金账户与社区身份不匹配')
            funds.market = self
        self._team_funds = accounts

    def _identity(self, did, *, signing=True):
        w = self.wallets[did]
        status, notice = identity_state(self.chain.index, did, w.account)
        if signing and status=='active' and (not w.signer or sha256(w.signer.pubkey)!=w.account.keys[0]):
            return 'pending', '请重新关联当前身份的签名设备'
        return status, notice

    def _wallet(self, did, *, reading=False):
        w = self.wallets[did]
        if not reading:
            status, notice = self._identity(did)
            require(status=='active', notice)
        return w

    def _state(self, order, row):
        oid = order['id']
        trade = {**order, 'status':'failed' if row['cancelled'] else 'ordered', 'delivered':bool(row['opened'])}
        history = self.chain.claim_history(oid)
        trade.update(issueReported=bool(row['issue']),claimHistory=history,
                     secretExposed=bool(history or row['opened'] or row['issue']),
                     permissions=_permissions(order),fundingFee=order.get('fundingFee','0'))
        lock = self.chain.status(oid)
        if order.get('anchor') and row['signature']:
            trade['termsHash']=commitment('order',_signed(order)).hex()
            saved=self.db.execute('SELECT txid FROM order_funding WHERE id=?',(oid,)).fetchone()
            if saved and not lock and not row['cancelled']:
                trade['fundingPending']=True
            if lock and lock['status']=='confirmed':
                trade['termsTxId']=self.chain.tx(lock['txId']).inputs[0].txid
            elif order.get('separateFunding'):
                source=self.chain.status('anchor/'+oid)
                if source:
                    trade['termsTxId']=source['txId']
            elif saved:
                trade['termsTxId']=saved[0]
        if not lock or (row['cancelled'] and lock['status'] not in ('confirmed','pending')):
            return trade
        txid = lock['txId']
        trade.update(lockTxId=txid, status=lock['status'])
        if trade['secretExposed'] and lock['status']=='expired':
            trade['status']='detached'
        if lock['status'] != 'confirmed':
            return trade
        h = lock['height']
        trade.update(lockHeight=h, lockBlockHash=lock['blockHash'], lockIndex=lock['index'],
                     firstClaim=h+order['wait'], lastClaim=h+order['margin'], firstRefund=h+order['margin']+1, status='unknown')
        p = self.chain.payment(oid)
        if not p or p != conditions(order,h) or not p.accepts(self.chain.tx(txid),h):
            return trade
        result = self.chain.settlement(txid)
        if result:
            if result['status'] in ('claimed','refunded'):
                if result['status']=='claimed' and not self._signed_sale(order,row):
                    return trade
                trade.update(result, settlement=result['status'])
                if result['status']=='claimed':
                    trade['status']='confirmed'
            return trade
        if self.chain.index.payments.get(txid) != 'locked':
            return trade
        # 曾经发出的领取即便被撤块，到期仍要重新核对可退性。
        refund = self.chain.height+1 > p.deadline
        sent = self.chain.status(('refund/' if refund else 'claim/')+oid)
        if sent:
            trade['pendingTxId'] = sent['txId']
            trade['status'] = ('refundPending' if refund else 'claimPending') if sent['status']=='pending' else sent['status']
            if trade['status']=='confirmed':
                trade['status']='unknown'
            elif (refund and trade['status'] in ('unknown','detached')
                  and sent['txId'] not in self.chain.client.call('getrawmempool')
                  and self.chain.client.get_output(txid,0)==p.output):
                trade['status']='refundable'
        elif self.chain.client.get_output(txid,0) == p.output:
            trade['status'] = 'refundable' if refund else 'locked'
        return trade

    def _signed_sale(self, order, row):
        # 旧单与当时的签单、挂单登记核对，不依赖今天的钱包密钥。
        if row['id']!=order['id'] or not row['signature']:
            return False
        try:
            check_terms(self.chain,_signed(order),row['signature'],None,historical=True)
            return True
        except (ValueError,KeyError,TypeError):
            return False

    def _owner(self, did):
        w = self.wallets.get(did)
        return (w and w.owner_did) or did

    def snapshot(self, did, *, blocked=None):
        self.chain.sync()
        # A read-only visitor has no signing account, identity, order or balance.
        wallet = self._wallet(did,reading=True) if did is not None else None
        states = {k:self._identity(k,signing=False) for k in self.wallets}
        user_state = self._identity(did) if wallet else ('active','')
        if blocked is None:
            blocked = set()
        granted = set()
        trades = []
        for row in self.db.execute("""SELECT o.*, c.id IS NOT NULL AS requested, c.package IS NOT NULL AS sent,
                                             c.revision AS cloud_revision
                                      FROM orders o LEFT JOIN cloud_orders c ON c.id=o.id ORDER BY o.rowid DESC"""):
            order = json.loads(row['body'])
            t = self._state(order,row)
            if (t['delivery']!='result' and self._owner(t['buyer'])!=self._owner(t['seller'])
                    and (t['status']=='confirmed' or t['secretExposed'])):
                key = self._owner(t['buyer']),t['fingerprint']
                if t['status']=='confirmed' and t['delivered'] and t['license']=='resell':
                    granted.add(key)
                else:
                    blocked.add(key)
            if did in (t['seller'],t['buyer']):
                if t['status']=='ordered' and row['requested']:
                    t['cloudStatus']='sent' if row['sent'] else 'requested'
                    if did==t['buyer'] and row['sent']:
                        t['cloudRevision']=row['cloud_revision']
                if t['status'] not in ('confirmed','failed','refunded'):
                    if any(states.get(t[role],('pending',))[0]!='active' or
                           self.wallets[t[role]].account.lock.hex()!=lock for role,lock in (
                           ('buyer',order.get('payerLock',order['refundLock'])),('seller',order['sellerLock']))):
                        t['accountNotice']='交易方已换钥或身份待核，原单仍按原授权执行，请核对原收款和退款权限。'
                    if did==t['buyer'] and not wallet.refund_signer(order):
                        t['refundNotice']='当前钱包无原签退权限，请使用原签名器或将退款凭据交给约定的签退方。'
                trades.append(t)
            elif t['status']=='confirmed':
                trades.append({k:v for k,v in t.items() if k not in (*PRIVATE_RESULT,'issueReported','maxTotal','claimHistory')})
            elif t.get('demandId') and t['status'] not in ('failed','refunded'):
                # 让报价方看到需求已被占用，不公开未成交订单的金额和交付字段。
                trades.append(dict(buyer=t['buyer'],demandId=t['demandId'],status='pending'))
        blocked.difference_update(granted)
        active = {t['id']:t for t in trades if t['status']=='confirmed' and t['delivered']}
        listings, statements, reviews, pending = {}, [], {}, []
        ordered = {t.get('listingId') for t in trades}
        for row in self.db.execute('SELECT * FROM records ORDER BY rowid'):
            status = self.chain.status(row['ref'])
            if not status:
                continue
            txid = status['txId']
            entry = self.chain.accepted_record(txid)
            body = json.loads(row['body'])
            r = body['record']
            if status['status']!='confirmed' and row['author']==did and not status.get('external'):
                pending.append(dict(txId=txid,type=r['type'],status=status['status']))
            valid = entry and entry[0]==row['author'] and entry[1].matches(row['body'])
            if r['type']=='list':
                if 'replaces' in r:
                    # 已登记发送就冻结旧版。待确认、广播结果未知或撤块时只允许原交易重播。
                    old=listings.get(r['replaces'])
                    if old and old['seller']==row['author'] and old['fingerprint']==r['fingerprint']:
                        del listings[old['id']]
                    else:
                        valid=False  # 多层撤块后仍需保留历史订单关联的失效挂单。
                if valid or txid in ordered:
                    # 旧版此列保存外部地址，忽略旧链接。正文保存在社区库。
                    sample=row['sample'] or ''
                    enabled = (valid and states.get(row['author'],('pending',))[0]=='active'
                               and (self._owner(row['author']),r['fingerprint']) not in blocked)
                    listings[txid]=dict(r, id=txid, active=bool(enabled), publishedAt=row['published'],
                                        sample=json.loads(sample) if sample.startswith('{') else None)
            elif valid and r['type']=='statement':
                statements.append(dict(r,id=txid))
            elif valid and r['type']=='review' and r['tradeId'] in active:
                trade = active[r['tradeId']]
                if entry[1].parent == Reference(trade['txId'],len(self.chain.payment(trade['id']).payments)):
                    reviews[txid]=dict(r,id=txid)
            elif valid and r['type']=='reply' and r['reviewId'] in reviews:
                if entry[1].parent == Reference(r['reviewId'],1):
                    reviews[r['reviewId']]['reply']=r['text']
        accounts={k:w.account.keys[0] for k,w in self.wallets.items() if states[k][0]=='active'}
        self._merge_notes(accounts,active,statements,reviews)
        signed_listings.merge(self.db,listings,accounts,blocked,self._owner)
        # 挂单库损坏不应阻断原锁退款或已结清订单的交付。原快照只用于查单。
        for t in trades:
            if (t.get('lockTxId') and t['listingId'] not in listings and t.get('listingSignature')
                    and did in (t['seller'],t['buyer'])):
                signed_listings.restore(listings,t)
        fee=wallet.order_fee(self.policy,not wallet.supports_data) if wallet else None
        return dict(did=did, identities=[dict(did=k,name=w.name,ownerDid=w.owner_did,status=states[k][0]) for k,w in self.wallets.items()],
                    listings=sorted(reversed(listings.values()),key=lambda l:l['publishedAt'],reverse=True),
                    statements=statements[::-1], reviews=list(reviews.values())[::-1],
                    trades=trades,pendingRecords=pending,chain=dict(height=self.chain.height,offchainListings=True,**self.policy.quote(),
                        identityStatus=user_state[0],identityNotice=user_state[1],
                        fundingFee=None if fee is None else str(fee)))

    def _merge_notes(self, accounts, active, statements, reviews):
        # 只展示仍可验签的链下记录。原成交撤块或尚未签收时，同时隐藏评价和回复。
        for row in self.db.execute('SELECT * FROM web_notes ORDER BY rowid'):
            author=row['author']
            if author not in accounts:
                continue
            try:
                body=json.loads(row['body'])
                record=body['record']
                kind=record['type']
                pub=self.wallets[author].signer.pubkey
                sig=row['sig']
                if (kind not in ('review','reply','statement') or author!=record['author']
                        or sha256(pub)!=accounts[author] or not isinstance(sig,bytes)
                        or not sig.startswith(b'WEB1')):
                    continue
                digest=commitment(kind,body)
                if not approved(pub,digest,sig,kind):
                    continue
                note=dict(record,id=digest.hex(),offchain=True)
                if kind=='statement':
                    statements.append(note)
                elif kind=='review':
                    trade=active.get(record['tradeId'])
                    if (trade and author in (trade['buyer'],trade['seller'])
                            and body['parent']==trade['txId']):
                        reviews[note['id']]=note
                else:
                    review=reviews.get(record['reviewId'])
                    if not review or review['author']==author or body['parent']!=review['id']:
                        continue
                    trade=active[review['tradeId']]
                    if author in (trade['buyer'],trade['seller']) and 'reply' not in review:
                        review.update(reply=record['text'],replyId=note['id'],replyOffchain=True)
            except (KeyError,TypeError,ValueError,AttributeError):
                continue

    def _save_note(self, signer, record, ref, parent):
        kind=record['type']
        fields={'review':{'tradeId','score'},'reply':{'reviewId'},'statement':{'fingerprint'}}
        require(set(record)=={'type','author','text'}|fields[kind]
                and isinstance(record['text'],str) and record['text'].strip()
                and len(record['text'].encode('utf-16-le'))<=1000,'社区记录字段或正文无效')
        if kind=='review':
            require(type(record['score']) is int and 1<=record['score']<=5,'评分须为 1 至 5 星')
        body=dict(schema='community/note/1',record=record,parent=parent.txid if parent else None)
        digest=commitment(kind,body)
        data=canonical(body)
        old=self.db.execute('SELECT * FROM web_notes WHERE ref=?',(ref,)).fetchone()
        if old:
            require(old['body']==data and old['author']==record['author'],'已存在不同内容的记录，请刷新核对')
        sig=old['sig'] if old else signer.message(kind,digest)
        require(isinstance(sig,bytes) and sig.startswith(b'WEB1') and approved(signer.pubkey,digest,sig,kind),
                '社区记录签名无效')
        if not old:
            with self.db:
                self.db.execute('INSERT INTO web_notes VALUES (?,?,?,?)',(ref,record['author'],data,sig))
        return dict(status='saved',recordId=digest.hex())

    def import_record(self, did, txid, record, context):
        require(isinstance(txid,str) and re.fullmatch('[0-9a-f]{64}',txid), '外部交易编号无效')
        _listing_fields(record,context.get('sample'))
        return self._submit(did,record,context,txid)

    def submit(self, did, record, context):
        return self._submit(did,record,context,None)

    def _submit(self, did, record, context, import_id):
        # 来自 JS prepare 的白名单记录。高风险字段独立与有效链核对。
        blocked=set()
        state=self.snapshot(did,blocked=blocked)
        w=self._wallet(did)
        kind=record['type']
        if kind=='withdraw':
            require(set(record)=={'type','seller','listingId'} and record['seller']==did
                    and isinstance(record['listingId'],str) and re.fullmatch('[0-9a-f]{64}',record['listingId']),
                    '只能撤销本人挂单')
            return signed_listings.save(self.db,w.signer,state,record,None,'withdraw/'+record['listingId'])
        retry=kind=='retryRecord'
        if retry:
            row=self.db.execute('SELECT body,sample FROM records JOIN rc_sent USING(ref) '
                                'WHERE author=? AND id=?',(did,record.get('txId'))).fetchone()
            require(row,'未找到本人的发布记录')
            record=json.loads(row['body'])['record']
            context={'sample':json.loads(row['sample']) if row['sample'] else None}
            kind=record['type']
        if kind=='buy':
            require(not w.owner_did, '请由本人核对并签字，代理授权不支持条件付款')
            listing=next((l for l in state['listings'] if l['id']==record['listingId'] and l['active']),None)
            require(listing and record['buyer']==did and record['seller']!=did
                    and listing['price']==record['amount'] and all(listing[k]==record[k] for k in
                    ('seller','license','mode','fingerprint','delivery')), '订单与挂单不匹配')
            return self._buy(record, context, state['trades'])
        parent=None
        if kind=='list':
            require((self._owner(did),record['fingerprint']) not in blocked, '同指纹数据尚无有效转售许可')
            require(record['seller']==did and record['mode']=='bundle'
                    and record['delivery'] in ('key','link','result'), '仅支持本人发布整包交易')
            if record['delivery']=='link':
                require(re.fullmatch('link-v1:[0-9a-f]{64}',record['fingerprint']) and not context.get('sample'),
                        '开放链接只登记地址指纹，不支持原件样本')
            else:
                require(not record['fingerprint'].startswith('link-v1:'),'链接不可作为原件发布')
            self.policy.check(record['price'])
        elif kind=='review':
            trade=next((t for t in state['trades'] if t.get('id')==record['tradeId']
                        and t['status']=='confirmed' and t['delivered']),None)
            require(trade and did==record['author'] and did in (trade['buyer'],trade['seller']), '仅结清并签收后可评价')
            parent=Reference(trade['txId'],len(self.chain.payment(trade['id']).payments))
        elif kind=='reply':
            review=next((r for r in state['reviews'] if r['id']==record['reviewId']),None)
            require(review and did==record['author'] and did!=review['author'] and any(
                t.get('id')==review['tradeId'] and did in (t['buyer'],t['seller']) for t in state['trades']), '无权回复')
            parent=Reference(review['id'],1)
        else:
            require(kind=='statement' and did==record['author'], '不支持的记录')
        body=canonical(dict(schema='community/1',record=record))
        ref = 'data/'+sha256(body).hex()
        if kind in ('review','reply'):
            ref = kind+'/'+did+'/'+(record.get('tradeId') or record['reviewId'])
        sample=canonical(context['sample']).decode() if kind=='list' and context.get('sample') else None
        prior=self.chain.status(ref)
        if kind in ('review','reply','statement') and hasattr(w.signer,'message'):
            require(not retry and not import_id and not prior,'请核对原链上记录，插件只保存本机社区签名')
            if kind=='statement':
                require(any(l['fingerprint']==record['fingerprint'] for l in state['listings']),'未找到对应挂单')
            return self._save_note(w.signer,record,ref,parent)
        if kind=='list' and not import_id and not prior:
            require(not retry,'缺少原签名交易，请核对原发布记录')
            fields=record.copy()
            if 'replaces' in fields:
                target=fields.pop('replaces')
                require(isinstance(target,str) and re.fullmatch('[0-9a-f]{64}',target),'挂单版本无效')
            _listing_fields(fields,context.get('sample'))
            return signed_listings.save(self.db,w.signer,state,record,context.get('sample'),ref)
        credential=self.chain.index.identities[did].credential
        note=Record.data(body,parent)
        if import_id:
            # 同时核对作者、完整正文和无父记录的 DATA，裸文件摘要不能证明挂单条款。
            require(self.chain.accepted_record(import_id)==(did,note),
                    '未找到有效链上已确认且作者、挂单正文一致的 DATA')
            require(not prior or prior['txId']==import_id, '同一挂单已关联其他交易')
            require(not self.db.execute('SELECT 1 FROM signed_listings WHERE ref=?',(ref,)).fetchone(),
                    '相同内容已有社区签名记录，请核对原挂单')
            require(self.chain.client.call('getbestblockhash')==self.chain.tip, '链尖已变化，请重新核对')
        if prior:
            existing=self.db.execute('SELECT body,sample FROM records WHERE ref=?',(ref,)).fetchone()
            require(existing and existing[0]==body and existing[1]==sample,
                    '已存在不同内容的记录，请刷新核对')
            if kind=='list' and prior['status']=='confirmed':
                require(any(l['id']==prior['txId'] and l['active'] for l in state['listings']),
                        '原挂单已被修改，请刷新后核对最新挂单')
            if kind=='list' and not retry:
                require(prior['status']=='confirmed', '原链上挂单尚未确认或已撤块，请核对原交易')
                return self._receipt(prior)
            return self._receipt(self.chain.retry_data(ref,credential,note))
        published=int(time.time()*1000)
        if import_id:
            with self.db:
                self.db.execute('INSERT INTO rc_imports VALUES (?,?)',(ref,import_id))
                self.db.execute('INSERT OR REPLACE INTO records VALUES (?,?,?,?,?)',
                                (ref,did,body,sample,published))
            return dict(status='confirmed',txId=import_id)
        require(not self.db.execute('SELECT 1 FROM rc_sent WHERE parent=? AND vout=?',
                                    (credential.txid,credential.vout)).fetchone(),
                '当前身份已有待确认发布，请先核对或重试原记录')
        with self.db:
            self.db.execute('INSERT OR REPLACE INTO records VALUES (?,?,?,?,?)',
                            (ref,did,body,sample,published))
        coin=w.fund(self.policy.fee,'publish')
        self.chain.sync()
        self._wallet(did)
        tx=IdentityClient(self.chain.client,self.chain.index).publish(did,credential,coin,w.signer,note,self.policy.fee)
        self.chain.submit(ref,tx,publication=True)
        return self._receipt(self.chain.status(ref))

    @staticmethod
    def _receipt(status):
        require(status['status'] in ('confirmed','pending'), '交易状态待核实，请勿重复提交')
        return dict(status=status['status'],txId=status['txId'])

    def _buy(self, record, context, trades):
        buyer=self._wallet(record['buyer'])
        seller=self._wallet(record['seller'])
        price=self.policy.check(record['amount'])
        demand=context.get('demandId')
        for t in trades:
            if t['status'] in ('failed','refunded') or t['buyer']!=record['buyer']:
                continue
            require(not demand or t.get('demandId')!=demand, '需求已有进行中的订单')
            require(t['status']=='confirmed' or t.get('listingId')!=record['listingId'], '同一挂单已有订单，请查看我的交易')
        local=self.db.execute('SELECT body,signature FROM signed_listings WHERE id=?',(record['listingId'],)).fetchone()
        listing=json.loads(local['body']) if local else next(json.loads(r['body']) for r in self.db.execute('SELECT * FROM records')
                     if (self.chain.status(r['ref']) or {}).get('txId')==record['listingId'])
        oid=uuid4().hex
        p=self.policy
        separate=not buyer.supports_data
        fee=buyer.order_fee(p,separate)
        _budget(price,p,fee,context.get('maxTotal'))
        order=dict(record,id=oid,network='xctest2',demandId=demand,listing=listing,anchor='funding/1',separateFunding=separate,
                   sellerKey=seller.signer.pubkey.hex(),sellerLock=seller.account.lock.hex(),
                   sellerCredential=self.chain.index.identities[record['seller']].credential.txid,
                   buyerCredential=self.chain.index.identities[record['buyer']].credential.txid,
                   **buyer.route(),claimant=sha256(self.operator).hex(),
                   fundingFee=str(fee),maxTotal=context.get('maxTotal'),
                   sellerNet=str(price-p.commission),commission=str(p.commission),commissionLock=p.recipient.hex(),
                   lockFee=str(p.fee),settleFee=str(p.fee),wait=6,margin=36)
        if local:
            order['listingSignature']=local['signature'].hex()
        # 用占位承诺预查支付结构，不把占位值写入签单。
        try:
            conditions(dict(order,secretHash=sha256(b'quote').hex()),self.chain.height+1)
        except ValueError as exc:
            raise MarketError('领取、签退、退款地址或分账配置冲突，请核对钱包设置') from exc
        if record['delivery']=='result':
            request=context.get('analysis')
            require(isinstance(request,str) and request.strip() and len(request)<=500,'请确认分析请求')
            order['analysis']=request
            if context.get('inputFingerprint') is not None:
                require(_file_hash(context['inputFingerprint']), '买家文件指纹无效')
                order.update(inputFingerprint=context['inputFingerprint'],inputReceived=False)
        if hasattr(buyer.signer,'message'):
            buyer.signer.message('buy',commitment('buy',dict(record=record,context=context)))
        with self.db:
            self.db.execute('INSERT INTO orders(id,body) VALUES(?,?)',(oid,canonical(order)))
        return dict(status='ordered',orderId=oid)

    def transfer(self, did, data):
        self.chain.sync()
        require('secret' not in data, '禁止提交领取秘密原文，请更新客户端')
        oid, action=data['tradeId'], data['action']
        row=self.db.execute('SELECT * FROM orders WHERE id=?',(oid,)).fetchone()
        require(row and data['actor']==did,'订单或身份不匹配')
        order=json.loads(row['body'])
        seller_action=action in ('custodyKey','seal','inputReceived','prepareResult','cloudReceiver') or (action=='cancel' and did==order['seller'])
        require(did == order['seller' if seller_action else 'buyer'],'订单角色不符')
        state=self._state(order,row)
        status=state['status']
        cloud = None
        if action in ('cloudRequest','cloudReceiver') or 'cloud' in data:
            require(status=='ordered' and action in ('cloudRequest','cloudReceiver','seal'), '当前订单不能使用云盘交付')
            self._wallet(did)
            cloud = cloud_exchange(self.db,order,action,data)
            if action!='seal':
                return cloud
        if action=='cancel':
            require(status=='ordered' or (not seller_action and status=='expired'),'当前不可取消')
            with self.db:
                self.db.execute('UPDATE orders SET cancelled=1 WHERE id=?',(oid,))
            return dict(status='failed')
        if action=='refundTicket':
            from refund import ticket
            payment=self.chain.payment(oid)
            require(payment and state.get('lockHeight')==payment.block and conditions(order,payment.block)==payment,
                    '未找到可核对的锁款凭据')
            return ticket(state['lockTxId'],payment)
        if action=='reportIssue':
            require(status=='confirmed' and not row['opened'],'仅结清未签收时可反馈交付问题')
            with self.db:
                self.db.execute('UPDATE orders SET issue=1 WHERE id=?',(oid,))
            return dict(status=status,issueReported=True)
        if action=='refund':
            require(status=='refundable','请在到期后核对未领取的原锁款')
            buyer=self._wallet(did,reading=True)
            signer=buyer.refund_signer(order)
            require(signer, '请使用原签退权限，退款地址不能更换')
            if hasattr(buyer.signer,'payment'):
                buyer.signer.payment(self,order,self.chain.payment(oid),
                                     Coin.at(self.chain.tx(state['lockTxId'])),refund=True)
            txid=self.chain.refund('refund/'+oid,oid,signer)
            return dict(status='refundPending',txId=txid)
        if action in ('open','accept'):
            require(status=='confirmed','尚未核实有效领取')
            if action=='open':
                return dict(status=status,secret=self.chain.secret(state['lockTxId']).hex())
            require(data['digest']==order['digest'],'签收与本单密文不符')
            with self.db:
                self.db.execute('UPDATE orders SET opened=1 WHERE id=?',(oid,))
            return dict(status=status,delivered=True)
        require(status in ('ordered','expired'),'已提交或状态待核，请刷新订单')
        if action=='custodyKey':
            require(status=='ordered','锁款后不能更换钥匙包')
            self._wallet(did)
            return dict(custodyKey=verified_key(self.hold(),self.operator))
        if action in ('inputReceived','prepareResult'):
            self._wallet(did)
            require(order['delivery']=='result' and status=='ordered','订单不支持此操作')
            if action=='inputReceived':
                require(order.get('inputFingerprint') and order['inputFingerprint']==data.get('inputFingerprint'),
                        '买家文件与本单不符')
                update=dict(inputReceived=True)
            else:
                result=data.get('resultFingerprint')
                require(not order.get('inputFingerprint') or order.get('inputReceived'), '请先接收买家文件')
                require(_file_hash(result) and order.get('resultFingerprint',result)==result,'结果文件指纹无效或已变更')
                require(result!=order['fingerprint'],'不能将挂单原件作为结果交付')
                update=dict(resultFingerprint=result)
            order.update(update)
            with self.db:
                self.db.execute('UPDATE orders SET body=? WHERE id=? AND signature IS NULL',(canonical(order),oid))
            return dict(status=status,**update)
        require(order['delivery']!='result' or order.get('resultFingerprint'),'请先准备结果文件')
        fields=hashes(data)
        if action=='seal':
            require(isinstance(data.get('envelope'),str) and re.fullmatch('04[0-9a-f]{248}',data['envelope']),
                    '请使用领款方公钥加密本单领取秘密')
            require(status=='ordered','锁款后不能更换钥匙包')
            if row['signature']:
                require(fields==hashes(order),'已经签单，不允许替换交付承诺')
            order.update(fields)
            signed=_signed(order)
            self._check_offer(order)
            signature=row['signature']
            if not signature:
                signer=self._wallet(did).signer
                digest=commitment('order',signed)
                signature=(signer.message('order',digest) if hasattr(signer,'message')
                           else signer.sign(digest,network='xctest2')).hex()
            check_terms(self.chain,signed,signature,self.operator)
            proof=self.hold(order=signed,signature=signature,envelope=data['envelope'])['proof']
            require(verify(self.operator,commitment('custody',signed),bytes.fromhex(proof)), '保管回执无效')
            with self.db:
                self.db.execute('UPDATE orders SET body=?,signature=?,proof=? WHERE id=?',
                                (canonical(order),signature,proof,oid))
                if cloud:
                    # 首次发送和旧库的已发包均为第 0 版。相同内容重试时忽略 JSON 键顺序。
                    prior=self.db.execute('SELECT package FROM cloud_orders WHERE id=?',(oid,)).fetchone()[0]
                    if prior is None or json.loads(prior)!=data['cloud']:
                        self.db.execute('UPDATE cloud_orders SET package=?,revision=revision+? WHERE id=?',
                                        (cloud,prior is not None,oid))
            return dict(status=status,verified=True)
        external = action in ('extensionQuote', 'extensionFund')
        if external:
            require(self.team_funds and did in self.team_funds and status=='ordered' and not state['secretExposed'],
                    '仅限团队钱包本人对未锁款、未揭示的有效订单备款')
        require((external or action in ('verify','lock')) and row['signature'] and fields==hashes(order),
                '未签单或专属钥匙包不符')
        self._check_offer(order)
        order=_signed(order)
        check_terms(self.chain,order,row['signature'],self.operator)
        require(verify(self.operator,commitment('custody',order),bytes.fromhex(row['proof'])), '保管回执无效')
        if action=='verify':
            return dict(status=status, verified=True)
        return self._lock(order, extension=data if external else None)

    def _check_offer(self, order):
        state = self.snapshot(order['buyer'])
        require(any(l['id']==order['listingId'] and l['active'] for l in state['listings']),
                '挂单或转售授权已失效，请重新核对')
        seller = self._wallet(order['seller'],reading=True)
        buyer = self._wallet(order['buyer'],reading=True)
        require(seller.account.keys[0]==sha256(bytes.fromhex(order['sellerKey'])) and seller.account.lock.hex()==order['sellerLock'],
                '卖家账户已变更，请重新下单')
        if 'payerKey' in order:
            require(all(order[k]==v for k,v in buyer.route().items()), '付款或退款权限已变化，请重新下单')
        else:
            require(buyer.account.keys[0].hex()==order['refundKey'] and buyer.account.lock.hex()==order['refundLock'],
                    '原订单付款权限已变化')
        fee=buyer.order_fee(self.policy,order.get('separateFunding'))
        _budget(int(order['amount']),self.policy,fee,order.get('maxTotal'))
        require(str(fee)==order.get('fundingFee','0'), '备款费已变化，请重新下单')

    def _funding(self, order, buyer, amount):
        """复用同一输入。未确认的备款不能当作锁款，也不能再次拆币。"""
        oid=order['id']
        note=Record.data_hash(commitment('order',order)) if order.get('anchor') else None
        separate=order.get('separateFunding',False)
        fee=self.policy.fee if separate else 0
        ref='anchor/'+oid
        anchor=self.chain.status(ref) if separate else None
        saved=self.db.execute('SELECT txid,vout FROM order_funding WHERE id=?',(oid,)).fetchone()
        if anchor:
            require(anchor['status'] in ('pending','confirmed'), '原存证待核实，请核对钱包，勿重复备款')
            txid,vout=anchor['txId'],0
        elif saved:
            txid,vout=saved
        elif self.chain.status(oid):
            coin=self.chain.funding(oid)
            require(coin, '原锁款资金待核实')
            txid,vout=coin.txid,coin.vout
        elif hasattr(buyer.signer,'funding'):
            return buyer.signer.funding(self,order,amount)
        else:
            if note and not separate:
                require(buyer.supports_data,'当前钱包不支持本单备款方式')
                funds=(self.team_funds or {}).get(order['buyer'])
                if funds:
                    coin=funds.fund(amount,'lock',note,order_id=oid)
                else:
                    coin=buyer.fund(amount,'lock',note)
            else:
                coin=buyer.fund(amount+fee,'lock')
            coin.require(buyer.account.lock,amount+fee)
            txid,vout=coin.txid,coin.vout
            with self.db:
                # 团队钱包在广播前已原子保存，其他接入钱包仍在此处登记。
                self.db.execute('INSERT INTO order_funding VALUES (?,?,?) ON CONFLICT(id) DO NOTHING',
                                (oid,txid,vout))
                require(self.db.execute('SELECT 1 FROM order_funding WHERE id=? AND txid=? AND vout=?',
                                        (oid,txid,vout)).fetchone(), '该订单已绑定其他备款')
            self.chain.sync()
        tx=self.chain.tx(txid)
        if not tx:
            require(txid in self.chain.client.call('getrawmempool'),
                    '原备款尚未确认或已撤块，请核对钱包，勿重复备款')
            return dict(status='fundingPending',txId=txid)
        if separate and not anchor:
            # 旧钱包只会返回普通精确输入。用已计入预算的一笔本人自转附上成交摘要。
            coin=Coin.at(tx,vout)
            coin.require(buyer.account.lock,amount+fee)
            self._check_offer(order)
            require(self.chain.index.output_evidence(txid,vout)['status']=='unspent'
                    and self.chain.client.get_output(txid,vout)==coin.prevout
                    and self.chain.client.call('getbestblockhash')==self.chain.tip,'原备款不可用或链尖已变化')
            signed=buyer.account.pay(coin,buyer.signer,(TxOutput(amount,buyer.account.lock),),fee,record=note)
            return dict(status='fundingPending',txId=self.chain.submit(ref,signed))
        return check_funding(self.chain,order,txid,vout) if note else Coin.at(tx,vout)

    def _lock(self, order, *, extension=None):
        oid=order['id']
        buyer=self._wallet(order['buyer'])
        require(not buyer.owner_did, '代理授权不支持条件付款')
        p=self.policy
        price=p.check(order['amount'])
        require(int(order['commission'])==p.commission and int(order['lockFee'])==int(order['settleFee'])==p.fee
                and order['commissionLock']==p.recipient.hex(), '费用已变化，请重新核对')
        def check_quote(source):
            rpc=self.chain.client.call
            rate=max(Decimal(str(v)) for v in (rpc('getnetworkinfo')['relayfee'],
                     rpc('getmempoolinfo')['mempoolminfee']))*COIN
            pay=conditions(order,self.chain.height+1)
            quote=payment_quote(pay,source,p.fee,relay_per_kb=int(rate),dust_per_kb=p.dust_rate,
                                account=buyer.account,extra_fees=(int(order.get('fundingFee','0')),),
                                budget=int(order['maxTotal']) if order.get('maxTotal') else None)
            require(not quote['issues'], '付款输入、手续费、最小输出或含费预算不符，已停止锁款')
            return pay

        # 备款可能收费。先按同样的输入脚本核算三种交易，再按实际输入和最新费率复核。
        required=price+2*p.fee
        check_quote(Coin('00'*32,0,TxOutput(required,buyer.account.lock)))
        if extension is not None:
            from extension_funds import accept
            return accept(self, order, extension)
        coin=self._funding(order,buyer,required)
        if isinstance(coin,dict):
            return coin
        self._check_offer(order)
        check_terms(self.chain,order,self.db.execute('SELECT signature FROM orders WHERE id=?',(oid,)).fetchone()[0],
                    self.operator)
        pay=check_quote(coin)
        if hasattr(buyer.signer,'payment'):
            buyer.signer.payment(self,order,pay,coin)
        txid=self.chain.lock(oid,pay,coin,buyer.signer,p.fee,buyer.account,expected_tip=self.chain.tip)
        return dict(status='pending',txId=txid)
