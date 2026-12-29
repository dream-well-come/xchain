"""原钱包可用自己的本机 Chain 和退款凭据构造签退，无需社区数据库或在线运营方。"""
import json
from xchain import sha256
from xchain.protocol import Coin
from xchain.protocol.audit import payment_status
from chain import GENESIS, _encode, _decode
from terms import require


def ticket(txid, payment, accounts=()):
    # Recover original public descriptors by script, even after identity rotation.
    # The SDK only needs the original payment. The wallet also rebuilds both locks.
    item = dict(schema='xctest2/refund/1', genesis=GENESIS, lockTxId=txid,
                payment=json.loads(_encode(payment)))
    if len(payment.payments) == 1:
        wanted = (payment.refund_lock, payment.payments[0].script)
        known = {a.lock:dict(keys=[k.hex() for k in a.keys],delay=a.delay)
                 for a in accounts if a.lock in wanted}
        if all(script in known for script in wanted):
            item['accounts'] = [known[script] for script in wanted]
    return item


def prepare_refund(chain, receipt, signer, expected_lock):
    """expected_lock 由钱包的原付款记录提供，不能照抄未经核对的来件。只签字，不广播。"""
    require(receipt.get('schema')=='xctest2/refund/1' and receipt.get('genesis')==GENESIS
            and receipt.get('lockTxId')==expected_lock, '网络或锁款编号与钱包记录不符')
    payment = _decode(json.dumps(receipt['payment']))
    require(payment.refund_key==sha256(signer.pubkey), '缺少原签退权限')
    chain.sync()
    lock = chain.tx(expected_lock)
    require(lock and payment.accepts(lock,payment.block), '原锁款或条款不符')
    source = lock.inputs[0]
    prior = chain.tx(source.txid)
    require(prior, '付款来源待核')
    chain.register_descriptors(payments=(payment,))
    audit = payment_status(chain.client,chain.index,payment,lock,Coin.at(prior,source.vout))
    require(audit['state']=='refund-window', '尚未到期、原锁已花费或状态待核')
    return payment.refund(Coin.at(lock),signer)
