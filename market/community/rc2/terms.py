"""本应用的链下订单约定。只用 RC2 通用 DATA、LOCK、PAID，不扩展共识。"""
import json
import os
import re
from dataclasses import dataclass
from xchain import TxOutput, sha256, verify
from xchain.protocol import Coin, Payment, Record, split
from xchain.transaction import MAX_MONEY

HASHES = ('secretHash', 'digest', 'factorHash', 'packageHash')


class MarketError(ValueError):
    """可直接展示的业务错误，不含接入方或节点的报文。"""


def require(ok, message):
    if not ok:
        raise MarketError(message)


def canonical(obj):
    return json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode()


def commitment(purpose, obj):
    return sha256(b'DataSovereign/xctest2/v1/' + purpose.encode() + b'\0' + canonical(obj))


def hashes(data):
    require(all(isinstance(data.get(k), str) and re.fullmatch('[0-9a-f]{64}', data[k]) for k in HASHES),
            '订单缺少有效的密文、秘密或钥匙包承诺')
    return {k: data[k] for k in HASHES}


@dataclass(frozen=True)
class Policy:
    fee: int = 50000
    commission: int = 0
    recipient: bytes = b''
    # RC2 普通中继配置。若目标节点配置不同，由接入方提供实际 dustrelayfee（聪/kB）。
    dust_rate: int = 1000
    maximum: int = MAX_MONEY

    def dust(self, script):
        return max(1, (3783 + 9 + len(script)) * self.dust_rate // 1000)

    def quote(self):
        require(type(self.fee) is int and self.fee > 0 and type(self.dust_rate) is int and self.dust_rate > 0,
                '手续费或中继策略配置无效')
        require(type(self.commission) is int and self.commission >= 0, '佣金无效')
        if self.commission:
            split([(self.recipient, self.commission)])
            require(self.commission >= self.dust(self.recipient), '佣金不足以中继，请调整或取消佣金')
        minimum = self.dust(bytes(35)) + self.commission
        maximum = min(self.maximum, MAX_MONEY-2*self.fee)
        require(minimum <= maximum, '当前策略没有可用的成交金额')
        return dict(minimum=str(minimum), maximum=str(maximum), commission=str(self.commission),
                    lockFee=str(self.fee), settleFee=str(self.fee))

    def check(self, amount):
        terms = self.quote()
        require(isinstance(amount,str) and re.fullmatch('[1-9][0-9]{0,15}', amount)
                and int(terms['minimum']) <= int(amount) <= int(terms['maximum']), '金额超出可结算范围')
        return int(amount)


def conditions(order, height):
    """签单绑定收款脚本、金额、手续费和相对期限。实际 H 在买家签字时确定。"""
    payees = [(bytes.fromhex(order['sellerLock']), int(order['sellerNet']))]
    if int(order['commission']):
        payees.append((bytes.fromhex(order['commissionLock']), int(order['commission'])))
    require(sum(v for _, v in payees) == int(order['amount']), '分账合计不符')
    return Payment(height, bytes.fromhex(order['claimant']), bytes.fromhex(order['refundKey']),
                   bytes.fromhex(order['refundLock']), bytes.fromhex(order['secretHash']),
                   split(payees), int(order['settleFee']), order['wait'], order['margin'])


def identity_state(index, did, account):
    """仅暂停依赖此锁的身份认定，其他争议、旧单资金操作独立判断。"""
    item = index.identities.get(did)
    action = index.check_action(did, account, automatic=True, identify=True)
    if action['reason'] == 'disputed-lock' or (not item and index.identity_status(did)['status']=='conflict'):
        return 'conflict', '身份锁存在归属争议，暂停新发布和交易，请核对身份历史'
    if action['pause'] or not item or item.account != account:
        return 'pending', '身份凭证待核实，请同步完整记录或重新关联钱包'
    if item.pending:
        return 'recovering', '正在找回账户，暂停新发布和交易'
    return 'active', ''


def _party(chain, order, role, lock_height):
    did = order[role]
    if role=='seller':
        key, lock = sha256(bytes.fromhex(order['sellerKey'])).hex(), order['sellerLock']
    else:
        key, lock = order.get('payerKey',order['refundKey']), order.get('payerLock',order['refundLock'])
    account = next((a for a in chain.accounts if a.lock.hex()==lock and a.keys[0].hex()==key),None)
    require(account, '缺少签约时的账户描述或原权限不符')
    if lock_height is None:
        status, notice = identity_state(chain.index, did, account)
        require(status=='active', notice)
    # 旧签单无凭证编号，仍须在有效历史中找到该身份使用原账户的记录。
    credential = order.get(role+'Credential')
    if lock_height is not None or credential:
        require(any(e['accepted'] and e['phase'] in ('register','rotate','finish','cancel','publish')
                    and e['output_script']==account.identity_lock.hex()
                    and (not credential or credential==e['txid'])
                    and (lock_height is None or e['height'] < lock_height)
                    for e in chain.index.identity_history.get(did,())), '无法核验原单身份授权')


def approved(pubkey, digest, signature, purpose):
    # 旧版节点和签名记录可以在仅有 RC2 SDK 的环境中独立核对。
    if len(signature) == 2421 and 'WEB3AI_PUBLIC_ORIGIN' not in os.environ:
        return verify(pubkey, digest, signature)
    if len(signature) != 2425 or not signature.startswith(b'WEB1'):
        return False
    try:
        from web_proof import approved as web_approved
    except ImportError as exc:
        raise MarketError('请使用支持网页钱包验签的 Python 环境') from exc
    return web_approved(pubkey, digest, signature, purpose)


def check_listing(body, listing_id, pubkey, signature):
    digest = commitment('listing', body)
    require(body['schema']=='community/listing/2' and digest.hex()==listing_id
            and approved(pubkey,digest,signature,'listing'), '挂单编号或卖家签名不符')


def check_funding(chain, order, txid, vout):
    """LOCK 只有两个固定输出，成交凭据在其实际花费的前序交易末尾。"""
    tx = chain.tx(txid)
    amount = sum(int(order[k]) for k in ('amount','lockFee','settleFee'))
    note = Record.data_hash(commitment('order',order))
    require(tx and 0 <= vout < len(tx.outputs)-1
            and tx.outputs[vout]==TxOutput(amount,bytes.fromhex(order['payerLock']))
            and tx.outputs[-1]==TxOutput(0,note.script)
            and all(not o.script.startswith(b'\x6a') for o in tx.outputs[:-1]),
            '备款来源或成交条款摘要不符，已停止交易')
    return Coin.at(tx,vout)


def check_terms(chain, order, signature, claimant, *, historical=False):
    height = None
    if historical:
        lock = chain.status(order['id'])
        payment = chain.payment(order['id'])
        require(lock and lock['status']=='confirmed' and payment and payment.claimant.hex()==order['claimant'],
                '原锁款或领取授权未确认')
        height = lock['height']
    # 只读对账按有效原锁认定领款权，签单和自动领取均须匹配实际运营方。
    if not historical or claimant is not None:
        require(claimant and sha256(claimant).hex()==order['claimant'], '原领款权限不符')
    for role in ('seller','buyer'):
        _party(chain, order, role, height)
    pub = bytes.fromhex(order['sellerKey'])
    require(order['network'] == 'xctest2' and order['seller'] != order['buyer']
            and (order['wait'],order['margin']) == (6,36)
            and approved(pub, commitment('order', order), bytes.fromhex(signature), 'order'), '签单、身份或收款权限不符')
    if order['listing']['schema']=='community/listing/2':
        require(order.get('anchor')=='funding/1' and order.get('listingSignature'), '缺少挂单签名或成交存证约定')
        check_listing(order['listing'],order['listingId'],pub,bytes.fromhex(order['listingSignature']))
    else:
        listing = chain.accepted_record(order['listingId'])
        require(listing and listing[0] == order['seller'] and listing[1].matches(canonical(order['listing'])),
                '挂单已撤回或内容不一致')
    fields = order['listing']['record']
    require(fields['type']=='list' and fields['price'] == order['amount'] and all(order[k] == fields[k] for k in
            ('fingerprint','seller','mode','license','delivery')), '挂单条款已变化')
    hashes(order)
    if 'anchor' in order:
        require(order['anchor']=='funding/1', '未知的成交存证约定')
        if historical:
            tx = chain.tx(lock['txId'])
            require(tx and len(tx.inputs)==1, '原锁款输入不符')
            source = tx.inputs[0]
            require(check_funding(chain,order,source.txid,source.vout)==chain.funding(order['id']),
                    '原锁款与成交存证不符')
