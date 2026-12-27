"""Offline tour of all eight modules. Fabricated inputs only; never broadcast."""
import json
from secrets import token_bytes

from xchain import Key, Transaction, TxOutput, p2pqh, sha256
from xchain.protocol import Account, Coin, CREDENTIAL, Grant, Payment, Record, split


def example():
    phone, computer, recovery, delegate, claimant = [Key.generate() for _ in range(5)]
    account = Account.public(phone.pubkey, computer.pubkey, recovery.pubkey)
    fee = 50_000

    def pending(tag, value, script):
        return Coin(sha256(tag).hex(), 0, TxOutput(value, script))

    registration = account.register(pending(b'registration', CREDENTIAL + fee, p2pqh(phone.pubkey)),
                                    phone, fee)
    credential = Coin.at(registration)
    record = Record.data(b'public demonstration v1', credential.ref)
    publication = account.publish(credential, pending(b'publication', fee, account.lock),
                                  phone, record, fee)
    if not Record.parse(publication.outputs[-1].script).matches(b'public demonstration v1'):
        raise RuntimeError("data record mismatch")

    # The authorization covers a single linear balance and its successor outputs.
    grant = Grant(sha256(phone.pubkey), sha256(delegate.pubkey), account.lock,
                  limit=200_000, first=1, last=1440)
    authorized = grant.create(pending(b'authorization', 950_000, account.lock),
                              phone, fee, account=account)
    spend, remaining = grant.spend(Coin.at(authorized), delegate, p2pqh(claimant.pubkey),
                                   120_000, fee, earliest=201, latest=207)
    revoked = remaining.revoke(Coin.at(spend, 1), phone, fee)

    order = split([(p2pqh(claimant.pubkey), 600_000), (p2pqh(delegate.pubkey), 250_000),
                   (p2pqh(computer.pubkey), 150_000)])
    secret = token_bytes(32)
    condition = Payment(block=300, claimant=sha256(claimant.pubkey),
                        refund_key=sha256(phone.pubkey), refund_lock=account.lock,
                        secret_hash=sha256(secret), payments=order, fee=fee)
    locked = condition.create(pending(b'conditional', condition.value + fee, account.lock),
                              phone, fee, account=account)
    # These are mutually exclusive outcomes. Never broadcast both.
    claimed = condition.claim(Coin.at(locked), claimant, secret)
    refunded = condition.refund(Coin.at(locked), phone)

    examples = (registration, publication, authorized, spend, revoked, locked, claimed, refunded)
    if any(Transaction.parse(t.serialize()) != t for t in examples):
        raise RuntimeError("payment encoding mismatch")
    return {'offline_only': True, 'encoded_transactions': len(examples),
            'credential_amount': credential.value, 'record_matched': True,
            'remaining_limit': remaining.available(201), 'new_period_limit': remaining.available(721),
            'fixed_recipients': len(order), 'last_claim': condition.deadline,
            'first_refund': condition.deadline + 1}


if __name__ == '__main__':
    print(json.dumps(example(), indent=2))
