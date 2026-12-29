"""Web wallet 2.1 bridge. Only public descriptors, expiring intents and approved signatures."""
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
import time
from contextlib import contextmanager
from urllib.request import build_opener, ProxyHandler, Request

from xchain import address, CScript, Transaction, TxOutput, p2pqh, script_address, sha256, verify
from xchain.protocol import Account, CREDENTIAL, Coin, fund, Record
from market import Wallet
from terms import canonical, commitment, conditions, identity_state, require, MarketError
from wallet_summary import _confirmed, _reservations
from web_proof import check_message, team_origin, ORIGINS

from suite import BACKEND
if not (BACKEND/'server/spending.py').is_file():
    raise ImportError('插件模式需要 WEB3AI_SUITE_ROOT 指向配套的合版或服务器版源码根目录')
sys.path.insert(0, str(BACKEND))
from server.spending import funding_sources, source, LIMIT
from server.protocol import descriptor, public_key
from server.service import Rejected

FEE = 50_000
ALLOWANCE = 100_000_000
GUEST = 'visitor'
REGISTRATION_UNAVAILABLE = '暂时无法核对这笔 DID 登记，请在钱包中查看确认状态，勿重复转账。'


def binary(s, n):
    require(type(s) is str and len(s) == 2*n and re.fullmatch('[a-f0-9]+', s), '插件响应编码错误')
    return bytes.fromhex(s)


def describe(account):
    return dict(keys=[k.hex() for k in account.keys], delay=account.delay)


def payment_details(payment, buyer, seller):
    """备款时展示的固定条件与锁款时的实际模板共用同一描述。"""
    require(payment.refund_lock==buyer.lock and len(payment.payments)==1
            and payment.payments[0].script==seller.lock, '收款或退款账户与原签单不符')
    return dict(claimant=payment.claimant.hex(), refundKey=payment.refund_key.hex(),
                refundAccount=describe(buyer), sellerAccount=describe(seller),
                amount=payment.principal, fee=payment.fee, secretHash=payment.secret_hash.hex(),
                wait=payment.wait, margin=payment.margin)


def unsigned(tx, coin):
    return dict(raw=tx.serialize().hex(), prevout=dict(amount=coin.value,script=coin.prevout.script.hex()))


class Approval(Exception):
    def __init__(self, prompt):
        self.prompt = prompt


class Intents:
    def __init__(self):
        self.pending = {}

    def issue(self, action, params, record):
        now = time.monotonic()
        self.pending = {k:v for k,v in self.pending.items() if v[0] > now}
        require(len(self.pending) < 128, '待确认请求过多，请稍后再试')
        key = secrets.token_hex(16)
        self.pending[key] = (now+180, record)
        return dict(id=key, action=action, params=params)

    def take(self, data):
        require(isinstance(data,dict) and set(data)=={'id','result'} and isinstance(data['result'],dict),
                '缺少审批回执')
        binary(data['id'],16)
        saved = self.pending.pop(data['id'],None)
        require(saved and saved[0] > time.monotonic(), '授权已使用或过期，请核对原操作')
        return saved[1], data['result']


class WebKey:
    """The SDK checks the public key and final transaction digest again at use time."""
    def __init__(self, pubkey):
        self.pubkey, self.prepared = pubkey, None

    def sign(self, digest, network='xctest2'):
        receipt, self.prepared = self.prepared, None
        require(receipt and network=='xctest2' and receipt[0]==digest, '须经插件确认本笔交易')
        return receipt[1]


class BrowserSigner(WebKey):
    def __init__(self, portal, key, refund):
        super().__init__(key)
        self.portal = portal
        self.refund = WebKey(refund)
        self.intent = None
        self.wallet_order_funding = False

    @contextmanager
    def operation(self, did, args, approval):
        request = (did,sha256(canonical(args)))
        previous = result = None
        if approval is not None:
            previous,result = self.portal.actions.take(approval)
            require(previous['request']==request, '签名与当前身份或请求不符')
        self.intent = (request,previous,result)
        # The gateway supplies this only from the authenticated session,
        # outside the page's data. The request hash binds this choice to
        # this operation; another login for the same DID cannot switch it.
        self.wallet_order_funding = args.get('walletOrderFunding') is True
        try:
            yield
        finally:
            self.intent = self.prepared = self.refund.prepared = None
            self.wallet_order_funding = False

    def listing_fields(self):
        previous = self.intent[1]
        if previous:
            require('listing' in previous, '挂单审批不匹配')
            return previous['listing']
        return dict(publishedAt=int(time.time()*1000),nonce=secrets.token_hex(16))

    def ask(self, action, params, *, lock_plan=None, **values):
        request,previous,result = self.intent
        # 备款不绑定区块。仅实际锁款须同时绑定链尖，防止同高换分支后复用旧审批。
        tip = self.portal.chain.tip if action=='signLock' else None
        challenge = canonical([action,params,lock_plan,tip])
        if previous is None:
            prompt = self.portal.actions.issue(action,params,dict(request=request,challenge=challenge,**values))
            if lock_plan is not None:
                prompt['lockPlan'] = lock_plan
            raise Approval(prompt)
        require(previous['challenge']==challenge, '交易条件或链尖已改变，请重新核对')
        return result

    def message(self, purpose, digest, **values):
        res = self.ask('signMessage',dict(purpose=purpose,digest=digest.hex()),**values)
        sig = binary(res.get('signature'),2420)
        origin = self.portal.origin
        require(set(res)=={'publicKey','signature'} and res['publicKey']==self.pubkey.hex()
                and check_message(self.pubkey,digest,sig,purpose,origin), '钱包身份或业务签名不符')
        return b'WEB1'+bytes([2 if self.portal.hosted else ORIGINS.index(origin)])+sig

    def payment(self, market, order, payment, coin, *, refund=False):
        require((self.portal.lab or getattr(self.portal,'team_home',None)) and payment.fee==FEE and not int(order['commission']),
                '当前网络或费用不支持此付款方式')
        buyer = market.wallets[order['buyer']].account
        seller = market.wallets[order['seller']].account
        if refund:
            # Even after a seller rotates, construct only the original payment descriptors.
            if buyer.lock != payment.refund_lock or seller.lock != payment.payments[0].script:
                old = {a.lock: a for a in market.chain.accounts}
                buyer, seller = old.get(payment.refund_lock), old.get(payment.payments[0].script)
            require(buyer and seller and sha256(self.refund.pubkey)==payment.refund_key,
                    '请用原钱包和原签退权限办理退款')
        details = dict(block=payment.block, **payment_details(payment,buyer,seller))
        if refund:
            tx = Transaction((coin.input(),),(TxOutput(payment.principal,payment.refund_lock),),
                             locktime=payment.deadline)
            key,redeem = self.refund,payment.redeem
            params = dict(**unsigned(tx,coin),payment=details)
        else:
            tx = Transaction((coin.input(),),(payment.output,TxOutput(0,payment.record.script)),
                             locktime=payment.block-1,expiry=payment.block)
            key,redeem = self,buyer.redeem
            params = dict(**unsigned(tx,coin),payment=details,termsHash=commitment('order',order).hex())
        receipt = self.ask('signRefund' if refund else 'signLock',params)
        key.prepared = checked_tx(receipt,key.pubkey,tx,coin,redeem)

    def funding(self, market, order, amount):
        team = getattr(self.portal, 'team_home', None)
        if team and not self.wallet_order_funding:
            require(not self.portal.hosted, '请使用支持订单备款的本站钱包重新登录')
            terms = commitment('order',order)
            account = market.wallets[order['buyer']].account
            coin = self.portal.preallocated(self.pubkey,'order',amount+FEE)
            tx = Transaction((coin.input(),),(TxOutput(amount,account.lock),TxOutput(0,Record.data_hash(terms).script)))
            reply = self.ask('signFunding',dict(**unsigned(tx,coin),termsHash=terms.hex()))
            _,signature = checked_tx(reply,self.pubkey,tx,coin)
            signed = tx.with_script(0,CScript([signature,self.pubkey]))
            client = market.chain.client
            require(client.preflight(signed)['allowed'] and client.call('getbestblockhash')==market.chain.tip,
                    '备款预检未通过，请重新核对')
            # Never sign a second debit if the broadcast response was lost.
            with market.db:
                market.db.execute('INSERT INTO order_funding VALUES (?,?,0)',(order['id'],signed.txid))
            require(client.broadcast(signed)==signed.txid, '广播待核实，请核对原交易号')
            return dict(status='fundingPending',txId=signed.txid)
        require(self.portal.lab or team, '请在已连接的团队市场或本机隔离环境中备款')
        terms = commitment('order',order)
        account = market.wallets[order['buyer']].account
        plan = None
        if (team and order.get('anchor')=='funding/1' and not order.get('separateFunding')
                and order.get('commission')=='0' and order.get('refundKey')==sha256(self.refund.pubkey).hex()):
            # 仅返回签单中的公开付款条件。旧版仍只处理 amount 和 termsHash，回执格式不变。
            pay = conditions(order,market.chain.height+1)
            require(pay.fee==FEE and pay.value+FEE==amount, '备款与锁款模板金额不符')
            plan = dict(orderId=order['id'],buyer=order['buyer'],seller=order['seller'],termsHash=terms.hex(),
                        payment=payment_details(pay,account,market.wallets[order['seller']].account))
        result = self.ask('fundOrder',dict(amount=amount,termsHash=terms.hex()),lock_plan=plan)
        raw = result.get('raw')
        require(set(result)=={'raw','txid'} and type(raw) is str and 0 < len(raw) <= 2*LIMIT,
                '缺少完整备款交易')
        chain = market.chain
        try:
            tx = Transaction.parse(binary(raw,len(raw)//2))
            require(tx.serialize().hex()==raw and tx.txid==result['txid'] and 1<=len(tx.inputs)<=26
                    and tx.outputs[0]==TxOutput(amount,account.lock), '备款金额、编号或目的账户不符')
            sources = [source(i) for i in tx.inputs]
            ordinary = {s.script for s in sources if not s.redeem}
            require(len(ordinary)<=1 and all(s.redeem or (sha256(s.pub) not in account.keys
                    and s.pub!=self.refund.pubkey) for s in sources), '普通地址和协议权限不符')
            # A purely protocol-funded transaction has no ordinary input or address.
            # In that case restrict both accepted scripts to the protocol account.
            funding_sources(tx,account.lock,next(iter(ordinary),account.lock),p2pqh(self.pubkey),terms)
            points = [(i.txid,i.vout) for i in tx.inputs]
            if team:
                # The page never supplies prevouts. Match each RPC value to
                # an independently indexed, mature output on this branch.
                require(chain.index.complete and chain.index.tip==(chain.height,chain.tip),
                        '备款索引尚未同步，请稍后核对')
                require(not _reservations(market.db).intersection(points),
                        '备款输入已被其他交易预留，请刷新钱包')
                available = {}
                for script in {s.script for s in sources}:
                    available.update(_confirmed(chain,script))
            prev = chain.client.get_outputs(points,include_mempool=True)
            require(len(set(points))==len(points)==len(prev) and
                    (not team or all(available.get(point)==out for point,out in zip(points,prev))) and
                    chain.client.get_outputs(points,include_mempool=False)==prev and
                    all(p and s.verifies(tx,n,p) and chain.index.output_evidence(*points[n])['status']=='unspent'
                        for n,(s,p) in enumerate(zip(sources,prev))) and tx.fee(prev)==FEE,
                    '输入已花费、未确认、签名错误或费用不符')
            require(chain.client.preflight(tx)['allowed'] and chain.client.call('getbestblockhash')==chain.tip,
                    '备款交易预检未通过，请核对原订单')
        except MarketError:
            raise
        except (IndexError,ValueError,TypeError,OverflowError):
            raise MarketError('备款结构、找零或签名不符') from None
        # Persist the binding before broadcast. A lost response never authorizes a second debit.
        with market.db:
            market.db.execute('INSERT INTO order_funding VALUES (?,?,0)',(order['id'],tx.txid))
        require(chain.client.broadcast(tx)==tx.txid, '广播待核实，请先核对原交易号')
        if self.portal.lab:
            self.portal.lab.mine()
            chain.sync()
        return dict(status='fundingPending',txId=tx.txid)


def checked_tx(result, pub, tx, coin, redeem=None):
    digest = tx.sighash(0,coin.prevout,redeem)
    sig = binary(result.get('signature'),2421)
    require(set(result)=={'publicKey','signature','digest'} and result['publicKey']==pub.hex()
            and result['digest']==digest.hex() and verify(pub,digest,sig), '请核对钱包、交易和签名')
    return digest,sig


class Portal:
    def __init__(self, market, lab, origin, *, team_home=None):
        require(team_home is None or lab is None and team_home.is_absolute(), '插件模式冲突')
        self.team_home = team_home
        self.market, self.lab, self.origin = market, lab, origin.encode()
        self.hosted = 'WEB3AI_PUBLIC_ORIGIN' in os.environ
        require(self.origin==(ORIGINS[0] if lab else team_origin()), '插件接入来源无效')
        if self.hosted:
            require(team_home and not lab and not market.wallets and not market.team_funds,
                    '服务器只接受本站插件验签，不允许预设钱包')
        self.actions, self.sessions = Intents(), Intents()
        self.allocations = {}
        self.chain = market.chain
        self.market.db.execute('CREATE TABLE IF NOT EXISTS web_notes(ref TEXT PRIMARY KEY,author TEXT,body BLOB,sig BLOB)')
        self.market.db.execute('''CREATE TABLE IF NOT EXISTS web_bindings(
            did TEXT, identity BLOB, pub BLOB, refund BLOB, PRIMARY KEY(did,identity))''')
        self.guest = next(iter(market.wallets),None)
        self.hidden = set(market.wallets)
        if team_home:
            db = market.db
            db.execute('CREATE TABLE IF NOT EXISTS web_accounts(did TEXT PRIMARY KEY,account TEXT,pub BLOB,refund BLOB)')
            with db:
                for did,account,pub,refund in db.execute('SELECT * FROM web_accounts'):
                    self.remember(did,descriptor(json.loads(account)),pub,refund,restore=True)

    def preallocated(self, pub, purpose, amount):
        coin, _ = self._allocation(pub, purpose, amount)
        return coin

    def _registration_source(self, pub):
        if self.hosted:
            return self._find_registration(pub, set()), False
        return self._allocation(pub, 'registration', CREDENTIAL + FEE, discover=True)

    def _allocation(self, pub, purpose, amount, *, discover=False):
        require(self.team_home and purpose in ('registration','order'), '团队预分配未启用')
        require(not discover or (purpose=='registration' and amount==CREDENTIAL+FEE), '仅支持查找登记专款')
        path = self.team_home/'allocations.json'
        wallet = address(pub,'xctest2')
        data = {}
        try:
            with open(path,'rb',opener=lambda p,f:os.open(p,f|os.O_NOFOLLOW|os.O_NONBLOCK)) as stream:
                st = os.fstat(stream.fileno())
                require(stat.S_ISREG(st.st_mode) and st.st_uid==os.getuid() and not st.st_mode & 0o077
                        and st.st_nlink==1 and st.st_size<=1024**2, '预分配文件权限或大小异常')
                data = json.load(stream)
        except FileNotFoundError:
            pass
        except (OSError, ValueError):
            raise MarketError('预分配文件不可用，请核对测试配置') from None
        require(isinstance(data,dict) and all(isinstance(r,dict) for r in data.values()), '预分配格式错误')
        rows, reserved = [], set()
        for allocations in data.values():
            if discover:
                for kind in ('order','registration'):
                    other = allocations.get(kind)
                    if isinstance(other,dict) and isinstance(other.get('txid'),str):
                        reserved.add(other['txid'].lower())
            if purpose not in allocations:
                continue
            entry = allocations[purpose]
            require(isinstance(entry,dict) and type(entry.get('amount')) is int
                    and type(entry.get('vout')) is int, '预分配字段错误')
            if discover and entry.get('address')==wallet:
                require(entry['amount']==amount and entry.get('status')=='confirmed',
                        '已有登记预分配尚未确认或金额不符，请核对原交易')
            if entry.get('address')==wallet and entry['amount']==amount and entry.get('status')=='confirmed':
                binary(entry.get('txid'),32)
                rows.append(entry)
        if discover and not rows:
            return self._find_registration(pub, reserved), False
        require(len(rows)==1, f'请先为日常地址 {wallet} 确认一笔 {amount/100_000_000:.8f} 测试币专用预分配。')
        row = rows[0]
        point = row['txid'],row['vout']
        tx = self.chain.tx(point[0])
        require(tx and tx.txid==point[0] and point[1]==0, '预分配未在当前链确认')
        if purpose=='registration':
            require((tx.inputs[0].txid,tx.inputs[0].vout)!=('00'*32,0xffffffff), '登记专款不能使用出块奖励')
        coin = Coin.at(tx,0)
        coin.require(p2pqh(pub),amount)
        require(self.chain.index.output_evidence(*point)['status']=='unspent'
                and self.chain.client.get_output(*point)==coin.prevout, '专用预分配已使用或暂不可用，请核对原交易')
        return coin, True

    def _find_registration(self, pub, reserved):
        # The ordinary transfer puts its recipient first. Never select change,
        # a reward, an order allocation, a partial amount or a second input.
        chain = self.chain
        require(chain.index.complete and chain.index.tip==(chain.height,chain.tip), '登记索引尚未同步')
        target = TxOutput(CREDENTIAL + FEE, p2pqh(pub))
        found = None
        for txid, raw in chain.db.execute('SELECT id,raw FROM rc_txs WHERE instr(raw,?)>0', (target.script,)):
            tx = Transaction.parse(raw)
            require(tx.txid==txid, '登记专款交易缓存不一致')
            if not tx.outputs or tx.outputs[0]!=target:
                continue
            if (tx.inputs[0].txid,tx.inputs[0].vout)==('00'*32,0xffffffff):
                continue
            status = chain.index.output_evidence(txid,0)['status']
            require(status in ('spent','unspent'), '登记专款状态待核实')
            if status=='spent':
                continue
            require(txid not in reserved, '登记专款已被其他预分配占用，请核对原交易')
            require(found is None, '存在多笔登记专款，请先核对，勿重复转账')
            found = Coin.at(tx,0)
        if found:
            require(chain.client.get_output(found.txid,0,include_mempool=False)==target
                    and chain.client.get_output(found.txid,0,include_mempool=True)==target,
                    '登记专款已使用或暂不可用，请核对原交易')
        require(chain.client.call('getbestblockhash')==chain.tip, '链尖已变化，请重新连接')
        return found

    def snapshot(self, did):
        state = self.market.snapshot(self.guest if did==GUEST else did)
        if did!=GUEST and state['chain'].get('identityStatus') not in (None,'active'):
            state['sessionRevoked'] = True
        state['identities'] = [i for i in state['identities'] if i['did'] not in self.hidden]
        if did==GUEST:
            state.update(did=GUEST,trades=[],pendingRecords=[],reviews=[])
            # Show visitors the same buyer quote as a connected plugin account.
            state['chain']['fundingFee']=str(FEE)
            state['identities'].append(dict(did=GUEST,name='访客',status='active'))
        state['chain'].update(plugin=True, guest=did==GUEST, isolated=bool(self.lab), team=not self.lab)
        if self.team_home and did==GUEST:
            state['chain'].update(identityStatus='active',identityNotice='')
        if not self.lab and not self.team_home:
            state['chain'].update(identityStatus='pending',identityNotice='团队模式仅供钱包授权和查账，隔离链可体验完整交易。')
        return state

    def _checked_snapshot(self, snapshot):
        require(isinstance(snapshot,dict) and snapshot.get('network')=='xctest2'
                and snapshot.get('walletFunding') is True and snapshot.get('status') in ('active','unregistered'),
                '请核对钱包版本、网络及身份状态')
        try:
            a = descriptor(snapshot['account'])
            pub, refund = public_key(snapshot['publicKey']), public_key(snapshot['refundPublicKey'])
        except (KeyError,TypeError,ValueError,Rejected):
            raise MarketError('钱包账户描述不符') from None
        require(sha256(pub)==a.keys[0] and sha256(refund) not in a.keys and
                snapshot.get('address')==script_address(a.redeem), '钱包地址或权限不符')
        if self.hosted:
            # A visitor can request a challenge but cannot append arbitrary
            # descriptors to the permanent chain index before proving ownership.
            self.chain.sync()
        else:
            self.chain.register_descriptors(accounts=(a,))
        require(type(snapshot.get('height')) is int and snapshot['height']==self.chain.height and snapshot.get('tip')==self.chain.tip,
                '钱包与社区链尖不同，请重新连接')
        did = snapshot.get('did')
        if snapshot['status']=='unregistered':
            require((self.lab or self.team_home) and did is None and self.chain.index.check_identity(None,a,'register')['status']=='ok',
                    '团队链需使用已登记的钱包身份')
        else:
            binary(did,32)
            if self.hosted:
                require(self.chain.tx(did), '此 DID 未在当前链登记')
            else:
                require(identity_state(self.chain.index,did,a)[0]=='active', '此 DID 未在当前链激活')
        return a, pub, refund, did

    def connect(self, snapshot):
        if isinstance(snapshot, dict) and 'registrationTxId' in snapshot:
            # A deposit reference can request only the unsigned registration
            # for that exact output. It is never proof of a login or ownership.
            try:
                require(self.team_home and not self.lab and self.origin == team_origin()
                        and set(snapshot) == {'network','walletFunding','status','did','address','height','tip',
                                              'account','publicKey','refundPublicKey','registrationTxId'}
                        and snapshot['status'] == 'unregistered' and snapshot['did'] is None
                        and type(snapshot['height']) is int, REGISTRATION_UNAVAILABLE)
                txid = snapshot['registrationTxId']
                binary(txid, 32)
                a, pub, refund, did = self._checked_snapshot(snapshot)
                return self._registration_prompt(dict(account=a, pub=pub, refund=refund, did=did,
                                                      registrationTxId=txid))
            except Exception:
                # No account proof yet. Do not disclose allocations or offer
                # a fallback deposit address, even on configuration errors.
                raise MarketError(REGISTRATION_UNAVAILABLE) from None
        a, pub, refund, did = self._checked_snapshot(snapshot)
        digest = commitment('session',dict(origin=self.origin.decode(),nonce=secrets.token_hex(32),
            address=snapshot['address'],did=did,refund=sha256(refund).hex(),tip=self.chain.tip))
        return dict(prompt=self.sessions.issue('signMessage',dict(purpose='session',digest=digest.hex()),
            dict(account=a,pub=pub,refund=refund,did=did,digest=digest)))

    def _team_deposit(self, item):
        pub = item['pub']
        if 'registrationTxId' not in item:
            return self._registration_source(pub)
        try:
            # Bind the caller's reference to a confirmed output before
            # consulting private allocation rules or looking for duplicates.
            txid = item['registrationTxId']
            parent = self.chain.tx(txid)
            require(parent and parent.txid == txid, REGISTRATION_UNAVAILABLE)
            expected = Coin.at(parent, 0)
            expected.require(p2pqh(pub), CREDENTIAL + FEE)
            coin, configured = self._registration_source(pub)
            require(coin == expected, REGISTRATION_UNAVAILABLE)
            return coin, configured
        except Exception:
            raise MarketError(REGISTRATION_UNAVAILABLE) from None

    def _registration_prompt(self, item):
        a, pub = item['account'], item['pub']
        if self.team_home:
            require(not self.chain.status('register/'+sha256(a.identity_lock).hex()),'身份已提交，请等待确认')
            coin, item['configured'] = self._team_deposit(item)
            if coin is None:
                return dict(registrationRequired=True,address=address(pub,'xctest2'),amount=CREDENTIAL+FEE)
        else:
            coin = self.allocate(a, pub)
        tx = Transaction((coin.input(),),(TxOutput(CREDENTIAL,a.identity_lock),TxOutput(0,a.registration.script)))
        return dict(prompt=self.sessions.issue('connect',dict(registration=unsigned(tx,coin)),
            dict(item,tx=tx,coin=coin)))

    def allocate(self, account, pub):
        require(self.lab, '只能使用隔离链发放测试币')
        if pub in self.allocations:
            saved,coin = self.allocations[pub]
            require(saved==account, '当前钱包已申请不同身份')
            return coin
        lab = self.lab
        require(len(self.allocations)<128 and not lab.client.call('getnetworkinfo')['networkactive'],
                '隔离链未就绪或本轮名额已满')
        lab.source+=1
        call=lab.client.call
        prev=call('getblock',call('getblockhash',lab.source),1)['tx'][0]
        change=p2pqh(lab.key.pubkey)
        reward=Coin(prev,0,TxOutput(50*ALLOWANCE,change))
        outputs=(TxOutput(CREDENTIAL+FEE,p2pqh(pub)),TxOutput(ALLOWANCE,account.lock),
                 TxOutput(reward.value-CREDENTIAL-2*FEE-ALLOWANCE,change))
        tx=fund(reward,lab.key,outputs,FEE)
        lab.client.broadcast(tx)
        self.allocations[pub]=(account,Coin.at(tx))
        lab.mine()
        self.chain.sync()
        return Coin.at(tx)

    def authorize(self, approval):
        item,result = self.sessions.take(approval)
        a,pub,refund,did = (item[k] for k in ('account','pub','refund','did'))
        self.chain.sync()
        if 'tx' not in item:
            require(set(result)=={'publicKey','signature'} and result['publicKey']==pub.hex()
                    and check_message(pub,item['digest'],binary(result['signature'],2420),'session',self.origin),
                    '登录签名无效，未建立会话')
            if did is None:
                require(self.chain.index.check_identity(None,a,'register')['status']=='ok', '身份已变更，请重新连接')
                return self._registration_prompt(item)
            if self.hosted and a not in self.chain.accounts:
                # Discover externally registered credentials only when the
                # presented identity lock actually occurs in confirmed history.
                require(self.chain.db.execute('SELECT 1 FROM rc_txs WHERE instr(raw,?)>0 LIMIT 1',
                                              (a.identity_lock,)).fetchone(), '尚未核实身份凭证')
                self.chain.register_descriptors(accounts=(a,))
        else:
            require((self.lab or self.team_home) and self.chain.index.check_identity(None,a,'register')['status']=='ok','身份登记已变化')
            tx,coin=item['tx'],item['coin']
            if self.team_home:
                if 'registrationTxId' in item:
                    require(not self.chain.status('register/'+sha256(a.identity_lock).hex()), REGISTRATION_UNAVAILABLE)
                require((coin,item['configured'])==self._team_deposit(item), '登记专款已变化，请重新连接')
            _,sig=checked_tx(result,pub,tx,coin)
            if self.hosted:
                self.chain.register_descriptors(accounts=(a,))
                require(self.chain.index.check_identity(None,a,'register')['status']=='ok', '身份登记已变化')
            signed=tx.with_script(0,CScript([sig,pub]))
            did=self.chain.submit('register/'+sha256(a.identity_lock).hex(),signed)
            if self.team_home:
                return dict(pending=True,txId=did)
            self.lab.mine()
            self.chain.sync()
        require(did not in self.hidden and identity_state(self.chain.index,did,a)[0]=='active','登记待确认，请重新连接')
        self.remember(did,a,pub,refund,authorized=True)
        return dict(did=did)

    def remember(self,did,a,pub,refund,*,restore=False,authorized=False):
        require(did not in self.hidden and sha256(pub)==a.keys[0] and sha256(refund) not in a.keys
                and sha256(self.market.operator) not in a.keys, '钱包权限不符')
        existing=self.market.wallets.get(did)
        db = self.market.db
        known = db.execute('SELECT pub,refund FROM web_bindings WHERE did=? AND identity=?',
                           (did,a.identity_lock)).fetchone()
        require(not known or tuple(known)==(pub,refund), '此 DID 的原退款权限已发生变化')
        changed = existing and existing.account != a
        if changed:
            # A reorg may restore an already authenticated registration. Never import
            # the refund authority from another account, even for the same DID.
            require(authorized and not restore and identity_state(self.chain.index,did,a)[0]=='active'
                    and any(e['accepted'] and e['output_script']==a.identity_lock.hex()
                            and (e['phase'] in ('rotate','finish') or
                                 (known and e['phase']=='register' and e['txid']==did))
                            for e in self.chain.index.identity_history.get(did,())),
                    '换钥或找回尚未在当前链确认，请核对原 DID')
        elif existing:
            require(existing.signer.pubkey==pub and existing.signer.refund.pubkey==refund,
                    '此 DID 的原退款权限已发生变化')
        with db:
            db.execute('INSERT OR IGNORE INTO web_bindings VALUES(?,?,?,?)',(did,a.identity_lock,pub,refund))
            if self.team_home and not restore:
                db.execute('''INSERT INTO web_accounts VALUES(?,?,?,?) ON CONFLICT(did) DO UPDATE SET
                    account=excluded.account,pub=excluded.pub,refund=excluded.refund''',
                    (did,json.dumps(describe(a)),pub,refund))
        if changed:
            self.actions.pending = {k:v for k,v in self.actions.pending.items() if v[1]['request'][0]!=did}
            self.sessions.pending = {k:v for k,v in self.sessions.pending.items() if v[1]['did']!=did}
        signer=BrowserSigner(self,pub,refund)
        self.market.wallets[did]=Wallet('DID '+did[:6],a,signer,None,funding_fee=FEE,refund_key=sha256(refund),
                                            old_signers=(signer.refund,),supports_data=True)


@contextmanager
def wallet_service(lab):
    # Separate official backend process, bound to the same offline node. RPC
    # credentials stay in the local backend. The page never sees a cookie path.
    env = dict(os.environ, WALLET_HOST='127.0.0.1:24971', WALLET_ISOLATED='1',
        WALLET_NODE_PORT=str(lab.client.port), WALLET_COOKIE=str(lab.root/'data/xctest2/.cookie'),
        WALLET_DB=str(lab.root/'lite-wallet.sqlite3'))
    proc=subprocess.Popen([sys.executable,'-B',str(BACKEND/'run.py')],env=env,
                          stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL)
    try:
        for _ in range(150):
            require(proc.poll() is None,'钱包服务启动失败，请检查 24971 端口')
            try:
                with build_opener(ProxyHandler({})).open('http://127.0.0.1:24971/v1/status',timeout=2) as f:
                    state=json.load(f)
                require(state.get('lab') is True and state.get('tip')==lab.chain.tip,'钱包与市场节点不一致')
                break
            except OSError:
                time.sleep(.1)
        else:
            raise RuntimeError('插件服务未就绪')
        yield
    finally:
        if proc.poll() is None:
            proc.terminate()
        proc.wait(timeout=20)
