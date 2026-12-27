"""Retry only an expired lock on a disposable, disconnected xctest2 node.

Same environment as test_protocol_lab.py. No external chain, user wallet or
persisted signing key is used. All signers below are disposable SDK test keys.
"""
import asyncio
from dataclasses import replace
import os
from pathlib import Path
import tempfile
from unittest.mock import patch

import httpx

from xchain import Key, TxOutput, address, p2pqh, script_address, sha256
from xchain.protocol import CREDENTIAL, Coin, Payment, Record, fund
from server.app import create_app
from server.service import Rejected, Wallet
from test_protocol_lab import FEE, Person, desc, node, payload


def current_reservation(wallet, coin):
    row = wallet.index.q('SELECT tx FROM reservations WHERE prev=? AND n=?',
                         (coin.txid, coin.vout)).fetchone()
    return row[0] if row else None


async def scenario(client):
    rpc = client.call
    assert rpc('getnetworkinfo')['networkactive'] is False and not rpc('getpeerinfo')
    miner, buyer, seller, agent = Key.generate(), Person(), Person(), Person()
    mine_to = address(miner.pubkey)

    def mine(n=1):
        return rpc('generatetoaddress', n, mine_to)[-1]

    mine(105)
    amount = 2_000_000
    txid = rpc('getblock', rpc('getblockhash', 1), 1)['tx'][0]
    reward = Coin(txid, 0, client.get_output(txid, 0))
    outs = [TxOutput(CREDENTIAL + FEE, p2pqh(person.owner.pubkey)) for person in (buyer, seller)]
    outs += [TxOutput(amount + 3 * FEE, p2pqh(buyer.owner.pubkey))] * 4
    outs += [TxOutput(reward.value - FEE - sum(o.amount for o in outs), p2pqh(miner.pubkey))]
    source = fund(reward, miner, outs, FEE)
    client.broadcast(source)
    mine()
    for i, person in enumerate((buyer, seller)):
        client.broadcast(person.account.register(Coin.at(source, i), person.owner, FEE))
    mine()

    terms = sha256(b'original-business-terms')
    funding_outputs = (TxOutput(amount + 2 * FEE, buyer.account.lock),
                       TxOutput(0, Record.data_hash(terms).script))
    funding = [fund(Coin.at(source, i), buyer.owner, funding_outputs, FEE) for i in (2, 3, 4, 5)]
    wallet = Wallet.from_environment()
    host = os.environ['WALLET_HOST']

    ordinary = address(Key.generate().pubkey)

    def old_entry():
        combined = wallet.view(address=ordinary, account=script_address(buyer.account.redeem),
                               daily=buyer.account.keys[0].hex())
        entry = next(e for e in combined['history'] if e['txid'] == old.txid)
        assert entry['delta'] < 0 and entry['state'] in ('detached', 'unknown')
        return entry

    def transport():
        app = create_app(wallet, host, lab=True)
        return httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=('127.0.0.1', 9876)),
                                 base_url='http://' + host)

    async def api(http, request, op='check', error=None):
        response = await http.post('/v1/protocol/' + op, json=request)
        body = response.json()
        if error:
            assert response.status_code >= 400 and body.get('code') == error, (op, response.status_code, body.get('code'))
        else:
            assert response.status_code == 200, (op, response.status_code, body.get('code'), body.get('detail'))
        return body

    def sign(coin, payment, digest=terms):
        tx = payment.create(coin, buyer.owner, FEE, account=buyer.account)
        p = dict(block=payment.block, claimant=payment.claimant.hex(), refundKey=payment.refund_key.hex(),
                 amount=payment.principal, refundAccount=desc(buyer.account), sellerAccount=desc(seller.account),
                 fee=FEE, secretHash=payment.secret_hash.hex(), wait=6, margin=36)
        request = buyer.request('signLock', **payload(tx, coin, termsHash=digest.hex(), payment=p))
        return tx, request, dict(request, raw=tx.serialize().hex())

    async with transport() as http:
        approval = buyer.request('signFunding', **payload(funding[0], Coin.at(source, 2), termsHash=terms.hex()))
        await api(http, approval)
        for op in ('preflight', 'broadcast'):
            out = await api(http, dict(approval, raw=funding[0].serialize().hex()), op)
            assert out['txid'] == funding[0].txid
        for prep in funding[1:]:
            client.broadcast(prep)
        mine()
        coin, no_reply, lost_ack, legacy = map(Coin.at, funding)
        h = rpc('getblockcount') + 1
        secret = sha256(b'isolated-node-test')
        payment = Payment(h, sha256(miner.pubkey), sha256(agent.refunder.pubkey),
                          buyer.account.lock, sha256(secret),
                          (TxOutput(amount, seller.account.lock),), FEE)
        # Existing databases have only a submission id and a reservation.
        legacy_tx, _, _ = sign(legacy, payment)
        wallet.index.reserve(legacy_tx)
        old, original, signed = sign(coin, payment)
        first = await api(http, original)
        for op in ('preflight', 'broadcast'):
            assert (await api(http, signed, op))['txid'] == old.txid
        assert old.txid in rpc('getrawmempool')
        await api(http, original, error='REPLAY')
        assert current_reservation(wallet, coin) == old.txid
        head = mine()
        assert wallet.view(tid=old.txid)['state'] == 'confirmed'
        next_payment = replace(payment, block=h+1)
        new, req, submitted = sign(coin, next_payment)
        await api(http, req, error='REPLAY')
        print('PASS pending and active lock reject another authorization')

        rpc('invalidateblock', head)
        assert rpc('getblockcount') == h-1
        await api(http, original, error='REPLAY')
        if old.txid in rpc('getrawmempool'):
            assert rpc('prioritisetransaction', old.txid, 0, -1_000_000)
        mine()
        assert old.txid not in rpc('getrawmempool')
        assert wallet.view(tid=old.txid)['state'] in ('detached', 'unknown')
        assert client.get_output(coin.txid, coin.vout) == coin.prevout
        assert current_reservation(wallet, coin) == old.txid
        assert not old_entry().get('superseded')
        print('PASS real rollback, original expiry passed, funding UTXO verified unspent')
    wallet.index.db.close()
    wallet = Wallet.from_environment()
    async with transport() as http:
        _, prior_check, _ = sign(legacy, next_payment)
        await api(http, prior_check, error='REPLAY')
        assert current_reservation(wallet, legacy) == legacy_tx.txid
        print('PASS legacy input with no verified lock metadata stays reserved')
        checked = await api(http, req)
        assert checked['digest'] != first['digest']
        assert checked['digest'] == new.sighash(0, coin.prevout, buyer.account.redeem).hex()
        assert current_reservation(wallet, coin) == old.txid
        for change in (dict(secret_hash=sha256(b'other')), dict(claimant=sha256(b'other')),
                       dict(refund_key=sha256(b'other'))):
            _, altered, altered_signed = sign(coin, replace(next_payment, **change))
            await api(http, altered, error='MISMATCH')
            await api(http, altered_signed, 'preflight', error='MISMATCH')
        _, altered, _ = sign(coin, next_payment, sha256(b'other-terms'))
        await api(http, altered, error='MISMATCH')
        await api(http, dict(req, raw=signed['raw']), 'preflight', error='MISMATCH')
        assert (await api(http, submitted, 'preflight'))['txid'] == new.txid
        assert current_reservation(wallet, coin) == old.txid
        assert new.txid not in rpc('getrawmempool')
        assert (await api(http, submitted, 'broadcast'))['txid'] == new.txid
        assert current_reservation(wallet, coin) == new.txid
        assert wallet.index.submitted(old.txid) and wallet.index.submitted(new.txid)
        await api(http, submitted, 'broadcast', error='REPLAY')
        assert rpc('getrawmempool') == [new.txid]
        assert not old_entry().get('superseded')
        mine()
        assert wallet.view(tid=new.txid)['state'] == 'confirmed'
        assert client.get_output(coin.txid, coin.vout) is None
        assert client.get_output(new.txid, 0) == next_payment.output
        assert old_entry().get('superseded') is True
        print('PASS only a confirmed spend of the identical outpoint supersedes an old lock')
        print('PASS fresh signature, same conditions and funding, read-only preflight, exactly one new broadcast')

    # Simulate an unknown response for both an unsent and an accepted transaction.
    # Unknown + never independently observed remains blocked even after expiry.
    payment = replace(payment, block=rpc('getblockcount') + 1)
    missing, _, unsent = sign(no_reply, payment)
    accepted, _, sent = sign(lost_ack, payment)
    original_call = wallet.client.call
    calls = []

    def interrupt(method, *args):
        if method == 'sendrawtransaction':
            calls.append(method)
            if len(calls) == 2:
                original_call(method, *args)
            raise TimeoutError('simulated RPC interruption')
        return original_call(method, *args)

    with patch.object(wallet.client, 'call', interrupt):
        for request in (unsent, sent):
            try:
                wallet.protocol(request, 'broadcast')
            except Rejected as exc:
                assert exc.code == 'UNAVAILABLE'
            else:
                raise AssertionError('broadcast acknowledgement was lost')
    assert len(calls) == 2 and rpc('getrawmempool') == [accepted.txid]
    settled_head = mine()
    wallet.index.db.close()
    wallet = Wallet.from_environment()
    async with transport() as http:
        assert old_entry().get('superseded') is True
        assert wallet.view(tid=missing.txid)['state'] == 'unknown'
        assert wallet.view(tid=accepted.txid)['state'] == 'confirmed'
        for source_coin, prior in ((no_reply, missing), (lost_ack, accepted)):
            _, check, attempted = sign(source_coin, replace(payment, block=payment.block+1))
            await api(http, check, error='REPLAY')
            await api(http, attempted, 'broadcast', error='REPLAY')
            assert current_reservation(wallet, source_coin) == prior.txid
        assert not rpc('getrawmempool')
        assert client.get_output(no_reply.txid, 0) == no_reply.prevout
        print('PASS both ambiguous-send cases remain protected across restart')

        # A claim discloses opening material. Even a full rollback cannot
        # establish that those bytes have become secret again.
        mine(5)
        claim = payment.claim(Coin.at(accepted), miner, secret)
        client.broadcast(claim)
        mine()
        assert wallet.view(tid=claim.txid)['state'] == 'confirmed'
        rpc('invalidateblock', settled_head)
        if accepted.txid in rpc('getrawmempool'):
            assert rpc('prioritisetransaction', accepted.txid, 0, -1_000_000)
        mine()
        assert accepted.txid not in rpc('getrawmempool')
        assert client.get_output(lost_ack.txid, 0) == lost_ack.prevout
        _, check, attempted = sign(lost_ack, replace(payment, block=payment.block+1))
        await api(http, check, error='REPLAY')
        await api(http, attempted, 'broadcast', error='REPLAY')
        record = wallet.index.reservation(lost_ack.txid, lost_ack.vout)
        assert record['admitted'] == 1 and record['spent'] == 1 and record['tx'] == accepted.txid
        print('PASS observed claim blocks relocking even after full rollback')
    wallet.index.db.close()


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(dir=os.environ['WALLET_TEST_TMP'], prefix='wallet-lock-') as folder:
        with node(Path(folder)) as isolated:
            asyncio.run(scenario(isolated))
