"""Offline full-node acceptance of the combined balance and native transfers."""
import asyncio
import httpx
import os
from pathlib import Path
import tempfile

from xchain import (CScript, Key, Transaction, TxOutput, address, p2pqh,
                    script_address, sha256)
from xchain.protocol import CREDENTIAL, Coin, Payment, Record, fund
from xchain.transaction import FINAL
from server.app import create_app
from server.service import Wallet, Rejected
from test_protocol_lab import FEE, Person, desc, node, payload


def signed(inputs, outputs):
    tx = Transaction(tuple(c.input(FINAL) for c, _, _ in inputs), tuple(outputs))
    for i, (coin, key, account) in enumerate(inputs):
        if account is None:
            tx = tx.sign(i, coin.prevout, key)
        else:
            digest = tx.sighash(i, coin.prevout, account.redeem)
            proof = CScript([key.sign(digest), key.pubkey, 0, account.redeem])
            tx = tx.with_script(i, proof)
    return tx


async def run(client):
    wallet = Wallet.from_environment()
    miner, ordinary, recipient = [Key.generate() for _ in range(3)]
    buyer, seller = Person(), Person()
    receive = p2pqh(recipient.pubkey)
    host = os.environ['WALLET_HOST']
    transport = httpx.ASGITransport(app=create_app(wallet, host, lab=True),
                                    client=('127.0.0.1', 8765))
    path = '/v1/wallet/' + address(ordinary.pubkey)
    params = dict(account=script_address(buyer.account.redeem), daily=buyer.account.keys[0].hex())

    def mine(n=1):
        client.call('generatetoaddress', n, address(miner.pubkey))

    async with httpx.AsyncClient(transport=transport, base_url='http://' + host) as http:
        async def combined():
            response = await http.get(path, params=params)
            assert response.status_code == 200, (response.status_code, response.text[:120])
            return response.json()

        async def submit(tx, method='preflight', code=200):
            r = await http.post('/v1/'+method, json=dict(raw=tx.serialize().hex()))
            assert r.status_code == code, (r.status_code, r.text[:120])
            if code == 200:
                assert r.json()['txid'] == tx.txid

        mine(105)
        reward = p2pqh(miner.pubkey)
        base = client.call('getblock', client.call('getblockhash', 1), 1)['tx'][0]
        coin = Coin(base, 0, TxOutput(5_000_000_000, reward))
        outs = [TxOutput(CREDENTIAL+FEE, p2pqh(p.owner.pubkey)) for p in (buyer, seller)]
        outs += [TxOutput(1_500_000, p2pqh(ordinary.pubkey)), TxOutput(900_000, buyer.account.lock)]
        outs += [TxOutput(coin.value - sum(o.amount for o in outs) - FEE, reward)]
        source = fund(coin, miner, outs, FEE)
        client.broadcast(source)
        mine()
        for i, p in enumerate((buyer, seller)):
            client.broadcast(p.account.register(Coin.at(source, i), p.owner, FEE))
        mine()
        s = await combined()
        assert s['available'] == 2_400_000 and len(s['utxos']) == 2
        assert s['account'] == params['account'] and len(s['history']) == 1
        assert s['history'][0]['delta'] == 2_400_000 and s['locked'] == 0 and not s['reserved']
        assert (await http.get(path)).json()['available'] == 1_500_000
        assert (await http.get(path, params={'account':address(ordinary.pubkey)})).status_code == 400
        assert (await http.get(path, params=[('account', params['account'])]*2)).status_code == 403
        for header in ('x-forwarded-for', 'cf-connecting-ip'):
            assert (await http.get(path, params=params, headers={header:'192.0.2.10'})).status_code == 403
        print('PASS one spendable balance, deduplicated history, credential excluded, old endpoint')

        terms = sha256(b'unified-order')
        note = TxOutput(0, Record.data_hash(terms).script)
        # A third-party DATA receipt must not reserve incoming money.
        bad = fund(Coin.at(source, 4), miner, (TxOutput(300_000, buyer.account.lock),
                   TxOutput(outs[4].amount - 300_000 - FEE, reward), note), FEE)
        client.broadcast(bad)
        mine()
        assert (await combined())['available'] == 2_700_000
        amount = 2_000_000
        inputs = [(Coin.at(source, 2), ordinary, None), (Coin.at(source, 3), buyer.owner, buyer.account)]
        prep = signed(inputs, (TxOutput(amount+2*FEE, buyer.account.lock),
                               TxOutput(250_000, buyer.account.lock), note))
        client.broadcast(prep)
        mine()
        s = await combined()
        assert s['available'] == 550_000 and len(s['reserved']) == 1
        assert s['reserved'][0]['txid'] == prep.txid and s['reserved'][0]['amount'] == 2_100_000
        assert s['history'][0]['delta'] == -FEE
        assert s['history'][0].get('kind') == 'funding' and s['history'][0]['principal'] == 2_100_000
        assert 'kind' not in next(e for e in s['history'] if e['txid'] == bad.txid)
        print('PASS mixed-source reservation, own change, no foreign fake reservation')

        h = client.call('getblockcount')+1
        claim = sha256(miner.pubkey)
        refund_key = sha256(buyer.refunder.pubkey)
        secret_hash = sha256(b'lab-secret')
        pay = Payment(h, claim, refund_key, buyer.account.lock, secret_hash,
                      (TxOutput(amount, seller.account.lock),), FEE)
        p = dict(block=h, claimant=claim.hex(), refundKey=refund_key.hex(), amount=amount,
                 refundAccount=desc(buyer.account), sellerAccount=desc(seller.account),
                 fee=FEE, secretHash=secret_hash.hex(), wait=6, margin=36)
        coin = Coin.at(prep)
        lock = pay.create(coin, buyer.owner, FEE, account=buyer.account)
        req = buyer.request('signLock', **payload(lock, coin, termsHash=terms.hex(), payment=p))
        for extension, expected in [({},409), (dict(ordinaryAddress=address(miner.pubkey)),409),
                                    (dict(ordinaryAddress=address(ordinary.pubkey)),200)]:
            r = await http.post('/v1/protocol/check', json=dict(req, **extension))
            assert r.status_code == expected, (r.status_code, r.text[:120])
        client.broadcast(lock)
        mine()
        s = await combined()
        assert s['available'] == 550_000 and not s['reserved'] and s['locked'] == amount
        print('PASS ordinary address binding, previous-transaction proof, lock principal only')
        mine(36)
        refund = pay.refund(Coin.at(lock), buyer.refunder)
        client.broadcast(refund)
        returning = await combined()
        assert returning['locked'] == 0 and returning['pending'] == amount
        assert returning['available'] == 550_000
        mine()
        s = await combined()
        assert s['locked'] == 0 and s['available'] == 2_550_000
        assert s['feePerKb'] == 1000
        print('PASS refunded coins available once, order no longer locked')

        # Spend a protocol input directly and then pay from both input types.
        def transfer(sources, value, change_to, destination=receive):
            total = sum(c.value for c, _, _ in sources)
            outputs = (TxOutput(value, destination), TxOutput(total - value - FEE, change_to))
            fee = len(signed(sources, outputs).serialize())
            return signed(sources, (outputs[0], TxOutput(total - value - fee, change_to)))

        protocol_input = [(Coin.at(refund), buyer.owner, buyer.account)]
        rejected = transfer(protocol_input, 100_000, reward)
        await submit(rejected, code=400)
        sent = transfer(protocol_input, 100_000, buyer.account.lock)
        raw = sent.inputs[0].script
        for altered in (raw[:3740] + b'\x51' + raw[3741:], raw[:3] + bytes([raw[3]^1]) + raw[4:]):
            try:
                wallet.submit(sent.with_script(0, altered).serialize().hex(), False)
            except Rejected as exc:
                assert exc.status == 400
            else:
                raise AssertionError('invalid selector or signature accepted')
        await submit(sent)
        await submit(sent, 'broadcast')
        mine()
        coin = Coin.at(bad, 1)
        topup = fund(coin, miner, (TxOutput(300_000,p2pqh(ordinary.pubkey)),
                                  TxOutput(coin.value-300_000-FEE, reward)), FEE)
        client.broadcast(topup)
        mine()
        inputs = [(Coin.at(topup), ordinary, None), (Coin.at(sent, 1), buyer.owner, buyer.account)]
        mixed = transfer(inputs, 2_000_000, buyer.account.lock)
        await submit(mixed)
        await submit(mixed, 'broadcast')
        await submit(mixed, 'broadcast')
        mine()
        s = await combined()
        assert s['available'] == 550_000 + mixed.outputs[1].amount
        assert s['history'][0]['delta'] == -2_000_000 - len(mixed.serialize())
        assert s['history'][0]['to'] == address(recipient.pubkey)
        print('PASS direct protocol and mixed transfers, real fees, guarded change and replay')

        # Confirm a second purchase and release a real seller receipt.
        coin = Coin.at(topup, 1)
        allocation = fund(coin, miner, (
            TxOutput(amount+3*FEE, p2pqh(ordinary.pubkey)),
            TxOutput(amount+3*FEE, p2pqh(buyer.owner.pubkey)),
            TxOutput(coin.value-2*amount-7*FEE, reward)), FEE)
        client.broadcast(allocation)
        mine()
        out = (TxOutput(amount+2*FEE, buyer.account.lock), note)
        regular = signed([(Coin.at(allocation), ordinary, None)], out)
        legacy = fund(Coin.at(allocation, 1), buyer.owner, (
            out[0], TxOutput(0, Record.data(b'earlier-order').script)), FEE)
        for tx in (regular, legacy):
            client.broadcast(tx)
        mine()
        s = await combined()
        assert {c['txid'] for c in s['reserved']} == {regular.txid, legacy.txid}
        assert not s['locked']
        secret = sha256(b'isolated-settlement')
        h = client.call('getblockcount')+1
        pay = Payment(h, claim, refund_key, buyer.account.lock, sha256(secret),
                      (TxOutput(amount, seller.account.lock),), FEE)
        lock = pay.create(Coin.at(regular), buyer.owner, FEE, account=buyer.account)
        client.broadcast(lock)
        mine(6)
        assert (await combined())['locked'] == amount
        settlement = pay.claim(Coin.at(lock), miner, secret)
        client.broadcast(settlement)
        awaiting = await combined()
        assert awaiting['locked'] == amount and awaiting['pending'] == 0
        seller_url = '/v1/wallet/'+address(recipient.pubkey)
        seller_params = dict(account=script_address(seller.account.redeem), daily=seller.account.keys[0].hex())
        pending = (await http.get(seller_url, params=seller_params)).json()
        assert pending['pending'] == amount and pending['available'] == 2_100_000
        mine()
        confirmed = (await http.get(seller_url, params=seller_params)).json()
        assert confirmed['available'] == 4_100_000 and not confirmed['reserved']
        assert (await combined())['locked'] == 0
        paid = transfer([(Coin.at(settlement), seller.owner, seller.account)],
                        1_000_000, seller.account.lock, p2pqh(ordinary.pubkey))
        await submit(paid, 'broadcast')
        mine()
        s = (await http.get(seller_url, params=seller_params)).json()
        assert s['available'] == confirmed['available'] - 1_000_000 - len(paid.serialize())
        assert client.get_output(paid.txid, 0) == TxOutput(1_000_000, p2pqh(ordinary.pubkey))
        print('PASS independent claim, pending settlement, direct seller transfer')

        held = Coin.at(legacy)
        source = [(held, buyer.owner, buyer.account)]
        destination = p2pqh(ordinary.pubkey)
        fee = len(signed(source, [TxOutput(held.value-FEE, destination)]).serialize())
        release = signed(source, [TxOutput(held.value-fee, destination)])
        before = await combined()
        await submit(release, 'broadcast')
        pending_release = (await combined())['history'][0]
        assert pending_release.get('kind') == 'release' and pending_release['principal'] == held.value-fee
        mine()
        after = await combined()
        assert not after['reserved'] and after['available'] == before['available'] + held.value-fee
        released = next(e for e in after['history'] if e['txid']==release.txid)
        assert released.get('kind') == 'release' and released['principal'] == held.value-fee
        assert next(e for e in after['history'] if e['txid']==prep.txid).get('kind') == 'funding'
        print('PASS verified self funding and release, fake receipts never labeled')
        print('PASS legacy reservation, explicit return to ordinary address')
        wallet.index.db.close()


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(dir=os.environ['WALLET_TEST_TMP'], prefix='wallet-mixed-') as d:
        with node(Path(d)) as client:
            asyncio.run(run(client))
