"""Bounded, read-only signing checks and independent revalidation before submission.

The caller supplies public descriptors, never a signer. Network, input, identity
and block evidence come from the wallet's own loopback node.
"""
from dataclasses import replace
import re

from xchain import (CScript, NetworkError, RPCError, Transaction, TxOutput, address_script, p2pqh, script_address,
                    sha256, verify)
from xchain.protocol import Account, CREDENTIAL, Coin, Payment, ProtocolIndex, Record
from xchain.protocol.audit import dust_threshold, fee_for_bytes, payment_quote
from xchain.protocol.common import SEQUENCE
from xchain.protocol.records import ACCOUNT, IDENTITY
from xchain.team import GENESIS
from xchain.transaction import FINAL

from .ledger import MATURITY, pq, require, verified_output
from .spending import PROTOCOL_FEE, funding_sources
from .service import LIMIT, Rejected, UNAVAILABLE

# This MVP rate applies only to protocol transactions. Ordinary wallet transfers
# continue to use their tighter size-based fee policy.
BASE = {'action', 'params', 'account', 'publicKey', 'refundPublicKey'}


def insist(ok, message='交易、账户或原始条件不匹配。', code='MISMATCH'):
    if not ok:
        raise Rejected(message, 400 if code == 'INVALID' else 409, code)


def fields(obj, names):
    insist(type(obj) is dict and set(obj) == set(names), '请求字段不完整或多余。', 'INVALID')


def binary(value, size=None):
    insist(type(value) is str and 0 < len(value) <= 2 * LIMIT and len(value) % 2 == 0
           and (size is None or len(value) == 2 * size)
           and re.fullmatch('[a-f0-9]+', value), '字节串格式或长度有误。', 'INVALID')
    return bytes.fromhex(value)


def public_key(value):
    raw = binary(value, 1313)
    insist(raw[0] == 1, '公钥格式有误。', 'INVALID')
    return raw


def descriptor(obj):
    fields(obj, ('keys', 'delay'))
    insist(type(obj['keys']) is list and len(obj['keys']) == 3, '账户需要三个权限。', 'INVALID')
    return Account(tuple(binary(k, 32) for k in obj['keys']), obj['delay'])


def transaction(raw):
    data = binary(raw)
    tx = Transaction.parse(data)
    insist(tx.serialize() == data and len(tx.inputs) == 1, '仅支持规范的单输入交易。')
    return tx


def check_funding(tx, account, owner, terms):
    outs = tx.outputs
    insist(tx.version == 2 and not tx.locktime and not tx.expiry
           and tx.inputs[0].sequence in (SEQUENCE, FINAL)
           and len(outs) in (2, 3) and outs[0].script == account.lock
           and (len(outs) == 2 or outs[1].script == p2pqh(owner))
           and outs[-1] == TxOutput(0, Record.data_hash(terms).script),
           '备款、找零或交易摘要与原条件不符。')


class Request:
    """Canonicalize and locally bind every supplied field before reading the node."""

    def __init__(self, payload, submit):
        extra = {'raw'} if submit else set()
        self.ordinary = None
        if type(payload) is dict and payload.get('action') == 'signLock' and 'ordinaryAddress' in payload:
            extra.add('ordinaryAddress')
            self.ordinary = address_script(payload['ordinaryAddress'], 'xctest2')
            insist(pq(self.ordinary), '备款来源须为普通收款地址。', 'INVALID')
        fields(payload, BASE | extra)
        self.payload = payload
        self.action = action = payload['action']
        self.account = descriptor(payload['account'])
        self.owner = public_key(payload['publicKey'])
        self.refunder = public_key(payload['refundPublicKey'])
        insist(sha256(self.owner) == self.account.keys[0]
               and sha256(self.refunder) not in self.account.keys, '账户日常钥匙或独立退款权限不符。')
        if self.ordinary:
            insist(self.ordinary[3:35] not in self.account.keys
                   and self.ordinary != p2pqh(self.refunder), '普通收款和协议钥匙须独立。')
        self.accounts = [self.account]
        p = payload['params']
        self.tx = self.signed = self.payment = self.redeem = None
        self.signer = self.owner
        if action == 'connect':
            if p == {}:
                insist(not submit, '连接查询没有可提交的交易。', 'INVALID')
                return
            fields(p, ('registration',))
            p = p['registration']
            extra = set()
        elif action == 'signFunding':
            extra = {'termsHash'}
        elif action == 'signLock':
            extra = {'payment', 'termsHash'}
        elif action == 'signRefund':
            extra = {'payment'}
        else:
            # Message signing is isolated in the extension, using browser origin.
            # It obtains status via a connect query, never a backend digest oracle.
            raise Rejected('未知的交易检查动作。', 400, 'INVALID')
        fields(p, {'raw', 'prevout'} | extra)
        fields(p['prevout'], ('amount', 'script'))
        self.prev = TxOutput(p['prevout']['amount'], binary(p['prevout']['script']))
        self.tx = tx = transaction(p['raw'])
        insist(len(p['raw']) <= 2048 and self.prev.amount > 0, '未签交易体积或输入金额有误。')
        self.item = item = tx.inputs[0]
        insist(not item.script, '输入脚本须为空。')
        if 'termsHash' in extra:
            self.terms = binary(p['termsHash'], 32)
        if action in ('connect', 'signFunding'):
            insist(self.prev.script == p2pqh(self.owner), '普通输入必须属于本人。')
            if action == 'connect':
                insist(tx.version == 2 and not tx.locktime and not tx.expiry
                       and item.sequence in (SEQUENCE, FINAL)
                       and tx.outputs == (TxOutput(CREDENTIAL, self.account.identity_lock),
                                          TxOutput(0, self.account.registration.script)),
                       '仅允许本人登记自己的身份凭证。')
            else:
                check_funding(tx, self.account, self.owner, self.terms)
        else:
            self._payment(p['payment'])
        self.fee = tx.fee([self.prev])
        self.digest = tx.sighash(0, self.prev, self.redeem)
        if submit:
            self.signed = signed = transaction(payload['raw'])
            # Compare the entire signed transaction, including all pushes and
            # selector bytes. Only a single canonical ALL|FORKID proof is valid.
            sig = signed.inputs[0].script[3:2424]
            insist(signed == tx.with_script(0, self.proof(sig))
                   and verify(self.signer, self.digest, sig, 'xctest2'),
                   '协议签名或已签交易与原交易不一致。')

    def proof(self, signature):
        path = [] if self.redeem is None else [0, self.redeem]
        return CScript([signature, self.signer, *path])

    def lock_binding(self, block=None):
        """Bind all signed conditions and the exact funding record.

        Reconstructing at the prior height admits only the height change.
        The signed digest commits to the input, payer script, amount, fees,
        payment script and record. No signer or private material is stored.
        """
        if self.action != 'signLock':
            return None
        digest = self.digest
        if block is not None:
            pay = replace(self.payment, block=block)
            original = replace(self.tx, locktime=block-1, expiry=block,
                               outputs=(pay.output, TxOutput(0, pay.record.script)))
            digest = original.sighash(0, self.prev, self.redeem)
        return sha256(b'xchain-wallet-lock-v1' + digest + self.terms)

    def _payment(self, p):
        fields(p, ('block', 'claimant', 'refundKey', 'refundAccount', 'sellerAccount',
                   'amount', 'fee', 'secretHash', 'wait', 'margin'))
        refund = descriptor(p['refundAccount'])
        self.seller = seller = descriptor(p['sellerAccount'])
        self.accounts += [refund, seller]
        claim_key, refund_key = binary(p['claimant'], 32), binary(p['refundKey'], 32)
        identity_keys = {k for account in self.accounts for k in account.keys}
        insist(p['wait'] == 6 and p['margin'] == 36 and p['fee'] == PROTOCOL_FEE
               and not identity_keys.intersection((claim_key, refund_key)),
               '领取和退款须独立于身份钥匙，时限须为固定模板。')
        self.payment = pay = Payment(p['block'], claim_key, refund_key, refund.lock,
                                     binary(p['secretHash'], 32), (TxOutput(p['amount'], seller.lock),),
                                     p['fee'], p['wait'], p['margin'])
        tx = self.tx
        insist(self.item.vout == 0 and self.item.sequence == SEQUENCE)
        if self.action == 'signLock':
            self.redeem = self.account.redeem
            insist(refund == self.account and seller != self.account
                   and self.prev.script == self.account.lock and pay.accepts(tx, pay.block),
                   '锁定脚本、单一收款、原账户或结算费不符。')
        else:
            self.signer = self.refunder
            self.redeem = pay.redeem
            insist(sha256(self.signer) == refund_key and self.prev == pay.output
                   and tx.version == 2 and tx.locktime == pay.deadline and not tx.expiry
                   and tx.outputs == (TxOutput(pay.principal, refund.lock),),
                   '退款签字人、原始锁、截止高度或退款去向不符。')

    def fees(self, status):
        rate = status['feePerKb']
        size = len(self.tx.with_script(0, self.proof(bytes(2421))).serialize())
        insist(fee_for_bytes(size, rate) <= self.fee == PROTOCOL_FEE
               and all(o.amount >= dust_threshold(o, 1000) for o in self.tx.outputs),
               '手续费超限或输出过小。')
        if self.action == 'signLock':
            coin = Coin(self.item.txid, self.item.vout, self.prev)
            quote = payment_quote(self.payment, coin, self.fee, relay_per_kb=rate,
                                  dust_per_kb=1000, account=self.account)
            insist(not quote['issues'], '领取、退款或锁款金额未满足节点费率。')


class Protocol:
    """One active branch, maintained under Wallet.lock. No private material."""

    def __init__(self, wallet):
        self.wallet = wallet
        self.chain = ProtocolIndex(network='xctest2', complete=True)
        self.known = set()

    def sync(self, status, accounts, pool):
        reader = self.wallet.reader
        # Bound the descriptor cache. Incomplete identity history always pauses
        # a new action, including after a restart or a branch rewind.
        if len(self.known) > 1024:
            self.chain = ProtocolIndex(network='xctest2', complete=True)
            self.known.clear()
        new = set(accounts) - self.known
        if new:
            self.chain.register_descriptors(accounts=new)
            self.known.update(new)
        height, tip = status['height'], status['tip']
        current, anchor = self.chain.tip
        if current and (current > height or self.wallet.index.block(current) != anchor):
            self.chain.rewind(0, GENESIS)
            current = 0
        for i in range(current + 1, height + 1, 128):
            for block in reader.get_blocks(range(i, min(i + 128, height + 1))):
                require(block['genesis'] == GENESIS and block['tip'] == tip
                        and block['block_hash'] == self.wallet.index.block(block['height']))
                self.chain.connect_block(block['height'], block['block_hash'], block['transactions'],
                                         block['previous_hash'], network=block['network'])
        require((self.chain.complete and self.chain.tip == (height, tip))
                or (height == 0 and tip == GENESIS))
        self.waiting = set()
        if pool:
            view = ('xctest2', GENESIS, tip, height + 1)
            ids = sorted(pool)
            _, rows = reader._read_many('getrawtransaction', [(k, False) for k in ids], view)
            for tid, raw in zip(ids, rows, strict=True):
                tx = Transaction.parse(bytes.fromhex(raw))
                require(tx.txid == tid)
                try:
                    note = Record.parse(tx.outputs[-1].script)
                except ValueError:
                    continue
                if note.kind in (IDENTITY, ACCOUNT):
                    self.waiting.add(note.body[33:])

    def identity(self, account, status):
        summary = self.chain.lock_status(account)
        did, state = summary['first'], summary['status']
        if state == 'retired':
            state = 'conflict'
        elif state == 'active':
            identity = self.chain.identity_status(did)
            state = identity['status']
            if state == 'active':
                if not identity['automatic'] or identity['lock'] != account.identity_lock.hex():
                    state = 'conflict'
                else:
                    point = identity['credential']
                    row = self.wallet.reader.call('gettxout', *point, True)
                    if row is None:
                        state = 'pending'
                    else:
                        require(verified_output(row, status['tip']) == TxOutput(CREDENTIAL, account.identity_lock)
                                and row['confirmations'] > 0)
        elif state == 'unused' or status['height'] == 0:
            state = 'unregistered'
        if state in ('active', 'unregistered') and account.identity_lock[2:34] in self.waiting:
            state = 'pending'
        return did, state

    def parent(self, req, status):
        item = req.item
        reader = self.wallet.reader
        row = reader.call('gettxout', item.txid, item.vout, True)
        insist(row is not None and row.get('tokenData') is None, '原输入已占用或不可用。')
        insist(verified_output(row, status['tip']) == req.prev
               and row['confirmations'] >= (MATURITY if row['coinbase'] else 1),
               '原输入金额、脚本或确认数不符。')
        proof = self.chain.output_evidence(item.txid, item.vout)
        h = status['height'] + 1 - row['confirmations']
        block = self.wallet.index.block(h)
        insist(proof['status'] == 'unspent' and proof['source_height'] == h
               and proof['source_hash'] == block, '原交易高度或分支不一致。', 'NETWORK')
        parent = Transaction.parse(bytes.fromhex(reader.call('getrawtransaction', item.txid, False, block)))
        require(parent.txid == item.txid and parent.outputs[item.vout] == req.prev)
        if req.action == 'signLock':
            insist(req.payment.block == status['height'] + 1, '锁定高度已变化。', 'NETWORK')
            self.check_funding_source(parent, req)
        elif req.action == 'signRefund':
            insist(req.payment.accepts(parent, h) and parent.inputs[0].sequence == SEQUENCE,
                   '原锁款高度、脚本或记录不匹配。')
            insist(status['height'] + 1 > req.payment.deadline, '尚未到退款高度。', 'EARLY')

    def check_funding_source(self, funding, req):
        """Bind every confirmed prevout, its authorized key and its actual spend."""
        try:
            sources = funding_sources(funding, req.account.lock, req.ordinary,
                                      p2pqh(req.owner), req.terms)
        except ValueError:
            raise Rejected('备款来源、找零或订单摘要不符。', 409, 'MISMATCH') from None
        prevouts = []
        for i, (item, signer) in enumerate(zip(funding.inputs, sources, strict=True)):
            proof = self.chain.output_evidence(item.txid, item.vout)
            insist(proof['status'] == 'spent' and proof['spender'] == funding.txid
                   and proof['source_hash'] and proof['source_hash'] == self.wallet.index.block(proof['source_height']),
                   '缺少备款原输入区块证据。')
            raw = self.wallet.reader.call('getrawtransaction', item.txid, False, proof['source_hash'])
            source = Transaction.parse(bytes.fromhex(raw))
            require(source.txid == item.txid)
            prev = source.outputs[item.vout]
            insist(signer.verifies(funding, i, prev), '备款的付款人或签名不匹配。')
            prevouts.append(prev)
        insist(funding.fee(prevouts) == PROTOCOL_FEE, '备款手续费不匹配。')

    def replacement(self, req, status, pool):
        """Only an admitted, expired and absent lock may be superseded.

        The caller must additionally recheck the original funding UTXO with
        mempool spends included, the current tip, the signature and policy.
        """
        index = self.wallet.index
        old = index.reservation(req.item.txid, req.item.vout)
        if old is None:
            return None
        tid = old['tx']
        insist(req.action == 'signLock' and old['admitted'] == 1 and old['spent'] == 0
               and 0 < old['expiry'] <= status['height'] and req.tx.expiry > old['expiry']
               and tid not in pool and index.submitted(tid)
               and index.lookup(tid, status['height'])['state'] in ('unknown', 'detached')
               and self.chain.complete and self.chain.output_evidence(tid, 0)['source_height'] is None,
               '原输入仍有提交记录，须先查清原交易。', 'REPLAY')
        insist(req.lock_binding(old['expiry']) == old['binding'],
               '重新锁款只能更新目标区块，原签字条件和备款用途必须保持一致。')
        return tid

    def evaluate(self, req, status, operation, pool):
        if req.action != 'signRefund':
            did, state = self.identity(req.account, status)
            if req.tx is None:
                return dict(network='xctest2', did=did, address=script_address(req.account.redeem),
                            height=status['height'], tip=status['tip'], status=state,
                            account=req.payload['account'], publicKey=req.owner.hex(),
                            refundPublicKey=req.refunder.hex())
            if req.action == 'connect':
                insist(state == 'unregistered'
                       and self.chain.check_identity(None, req.account, 'register')['status'] == 'ok',
                       '该身份已登记或存在未决记录。', 'IDENTITY')
            else:
                insist(state == 'active', '当前身份未激活或存在争议。', 'IDENTITY')
                if req.action == 'signLock':
                    insist(self.identity(req.seller, status)[1] == 'active', '收款身份未激活。', 'IDENTITY')
        req.replaces = self.replacement(req, status, pool)
        self.parent(req, status)
        req.fees(status)
        if operation == 'check':
            return dict(digest=req.digest.hex(), height=status['height'], tip=status['tip'])
        tid = req.signed.txid
        seen = self.wallet.index.lookup(tid, status['height'])['state']
        insist(not self.wallet.index.submitted(tid) and seen == 'unknown',
               '请先核对原交易编号，不可重复广播。', 'REPLAY')
        insist(self.wallet.client.preflight(req.signed).get('allowed') is True,
               '节点未通过交易预检。')
        return dict(txid=tid)

    def handle(self, payload, operation):
        insist(operation in ('check', 'preflight', 'broadcast'), '未知操作。', 'INVALID')
        try:
            req = Request(payload, operation != 'check')
        except (ValueError, TypeError, OverflowError):
            raise Rejected('协议字段、金额或脚本不合法。', 400, 'INVALID') from None
        wallet = self.wallet
        try:
            status = wallet.status()
            with wallet.index.db:
                pool = wallet.index.sync(wallet.reader, wallet.client, status)
                self.sync(status, req.accounts, pool)
                result = self.evaluate(req, status, operation, pool)
                insist(set(wallet.client.call('getrawmempool')) == pool and wallet.status() == status,
                       '链或待确认交易已变化，请重新核对。', 'NETWORK')
            if operation == 'broadcast':
                wallet._send_once(req.signed, lock_binding=req.lock_binding(), replaces=req.replaces)
            return result
        except Rejected:
            raise
        except NetworkError:
            raise Rejected('节点网络或同步状态不匹配。', 409, 'NETWORK') from None
        except RPCError as exc:
            if exc.code == 'tip-changed':
                raise Rejected('链分支已变化，请重新核对。', 409, 'NETWORK') from None
            raise Rejected(UNAVAILABLE, 503, 'UNAVAILABLE') from None
        except Exception:
            raise Rejected(UNAVAILABLE, 503, 'UNAVAILABLE') from None
