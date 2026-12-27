"""Construct public-only RC2 vectors. No backend, wallet files or network."""
import json
from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'sdk'))
from xchain import Transaction, TxOutput, p2pqh, script_address, sha256
from xchain.protocol import Account, Coin, Payment, Record


def vectors(keys, block=120, amount=200000):
    public = bytes.fromhex(keys['publicKey'])
    buyer = Account(tuple(map(bytes.fromhex, keys['account']['keys'])), keys['account']['delay'])
    seller = Account(tuple(bytes([i])*32 for i in (5, 6, 7)), 5040)
    fee = 50000
    digest = sha256(b'contract')
    pay = Payment(block, sha256(b'claim'), sha256(bytes.fromhex(keys['refundPublicKey'])),
                  buyer.lock, sha256(b'secret'), (TxOutput(amount, seller.lock),), fee)
    payment = dict(block=block, claimant=pay.claimant.hex(), refundKey=pay.refund_key.hex(),
                   refundAccount=keys['account'], sellerAccount=dict(keys=[k.hex() for k in seller.keys],
                   delay=seller.delay), amount=amount, fee=fee, secretHash=pay.secret_hash.hex(),
                   wait=6, margin=36)
    result = dict(address=script_address(buyer.redeem), funds=buyer.redeem.hex(),
                  credential=buyer.credential.hex(), redeem=pay.redeem.hex(), entries=[])
    def fixture(action, prev, outs, script=None, locktime=0, expiry=0, **extra):
        coin=Coin('ab'*32, 0, prev)
        tx=Transaction((coin.input(),), outs, locktime=locktime, expiry=expiry)
        params = dict(raw=tx.serialize().hex(), prevout=dict(amount=prev.amount, script=prev.script.hex()), **extra)
        result['entries'].append(dict(action=action, params=dict(registration=params) if action=='connect' else params,
                                     digest=tx.sighash(0,prev,script).hex()))
    fixture('connect',TxOutput(100000+fee,p2pqh(public)),(TxOutput(100000,buyer.identity_lock),TxOutput(0,buyer.registration.script)))
    source=TxOutput(amount+fee*2,buyer.lock)
    for change in [0, 100000]:
        fixture('signFunding',TxOutput(source.amount+fee+change,p2pqh(public)),(source,)+
                ((TxOutput(change,p2pqh(public)),) if change else ())+
                (TxOutput(0,Record.data_hash(digest).script),),termsHash=digest.hex())
    fixture('signLock',source,(pay.output, TxOutput(0,pay.record.script)),buyer.redeem,
            block-1,block,payment=payment,termsHash=digest.hex())
    fixture('signRefund',pay.output,(TxOutput(amount,buyer.lock),),pay.redeem,pay.deadline,payment=payment)
    return result


if __name__=='__main__':
    print(json.dumps(vectors(**json.load(sys.stdin))))
