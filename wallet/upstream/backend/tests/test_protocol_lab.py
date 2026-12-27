"""Opt-in, disposable xctest2 node. Never uses the configured team or a real wallet.

Run with the package SDK, XCHAIN_BIN, XCHAIN_OPENSSL_LIB and WALLET_TEST_TMP.
Only a new private subdirectory of WALLET_TEST_TMP is used.
"""
import asyncio
from contextlib import contextmanager
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
from unittest.mock import patch

import httpx
import run as entrypoint

from xchain import (Client, Key, RPCError, Transaction, TxOutput, address, p2pqh, sha256,
                    script_address)
from xchain.protocol import Account, CREDENTIAL, Coin, Payment, Record, fund
from xchain.team import GENESIS

from server.app import create_app
from server.service import Rejected, Wallet, decode

FEE = 50_000


@contextmanager
def node(root):
    data = root / 'data'
    data.mkdir(mode=0o700)
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    cookie = data / 'xctest2' / '.cookie'
    client = Client(port, cookie=cookie, genesis=GENESIS, timeout=10)
    cmd = [os.environ['XCHAIN_BIN'], '-xctest2', '-datadir=' + str(data), '-listen=0',
           '-connect=0', '-discover=0', '-dnsseed=0', '-listenonion=0', '-txindex=1',
           '-acceptnonstdtxn=0', '-server=1', '-rpcbind=127.0.0.1', '-rpcport=' + str(port),
           '-printtoconsole=0', '-dbcache=32', '-par=2']
    proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    try:
        for _ in range(400):
            if proc.poll() is not None:
                raise RuntimeError('isolated node failed to start')
            try:
                client.rules()
                break
            except RPCError as exc:
                if exc.code != -28:
                    raise
            except OSError:
                pass
            time.sleep(.1)
        else:
            raise RuntimeError('node warmup timeout')
        client.call('setnetworkactive', False)
        assert client.call('getblockcount') == 0
        os.environ.update(WALLET_HOST='127.0.0.1:24971', WALLET_ISOLATED='1',
                          WALLET_NODE_PORT=str(port), WALLET_COOKIE=str(cookie),
                          WALLET_DB=str(root / 'lab.sqlite3'))
        yield client
    finally:
        if proc.poll() is None:
            try:
                client.call('stop')
            except (OSError, RPCError):
                proc.terminate()
            proc.wait(timeout=60)


def desc(account):
    return dict(keys=[k.hex() for k in account.keys], delay=account.delay)


def ports():
    # Inspect the real launcher arguments without binding the user's ports.
    with patch.object(entrypoint.uvicorn, 'run') as start, patch.object(entrypoint.os, 'umask'), \
            patch.object(entrypoint.resource, 'setrlimit'):
        for port in (24961, 24971):
            with patch.dict(os.environ, WALLET_HOST=f'127.0.0.1:{port}'):
                with patch.object(entrypoint, 'create_app', side_effect=lambda wallet, **kw: wallet):
                    entrypoint.main()
                args = start.call_args
                assert args.kwargs['host'] == '127.0.0.1' and args.kwargs['port'] == port
                args.args[0].index.db.close()
        with patch.dict(os.environ, WALLET_ISOLATED='0'):
            try:
                entrypoint.main()
            except SystemExit:
                pass
            else:
                raise AssertionError('secondary port must be isolated-only')
        assert start.call_count == 2
    print('PASS loopback-only launcher arguments for both ports, secondary port restricted to lab')


def payload(tx, coin, **kw):
    return dict(raw=tx.with_script(0, b'').serialize().hex(),
                prevout=dict(amount=coin.value, script=coin.prevout.script.hex()), **kw)


class Person:
    def __init__(self):
        keys = [Key.generate() for _ in range(3)]
        self.owner, self.secondary, self.refunder = keys[0], keys[1], Key.generate()
        self.account = Account.public(*(k.pubkey for k in keys))

    def request(self, action='connect', **params):
        return dict(action=action, account=desc(self.account), publicKey=self.owner.pubkey.hex(),
                    refundPublicKey=self.refunder.pubkey.hex(), params=params)


async def run(client):
    call = client.call
    operator = Key.generate()
    buyer, seller, agent = Person(), Person(), Person()
    wallet = Wallet.from_environment()
    host = os.environ['WALLET_HOST']
    app = create_app(wallet, host, lab=True)
    transport = httpx.ASGITransport(app=app, client=('127.0.0.1', 9876))

    def mine(count=1):
        result = call('generatetoaddress', count, address(operator.pubkey))
        assert len(result) == count

    async with httpx.AsyncClient(transport=transport, base_url='http://' + host) as http:
        async def post(obj, name='check', failure=None):
            r = await http.post('/v1/protocol/' + name, json=obj)
            result = r.json()
            if failure:
                assert r.status_code >= 400 and result.get('code') == failure, (r.status_code, result.get('detail'), result.get('code'))
            else:
                assert r.status_code == 200, (r.status_code, result.get('detail'), result.get('code'))
            return result

        async def submit(req, tx, coin, redeem=None):
            check = await post(req)
            assert check['digest'] == tx.sighash(0, coin.prevout, redeem).hex()
            sent = dict(req, raw=tx.serialize().hex())
            assert (await post(sent, 'preflight'))['txid'] == tx.txid
            assert tx.txid not in call('getrawmempool')
            assert (await post(sent, 'broadcast'))['txid'] == tx.txid
            assert tx.txid in call('getrawmempool')
            try:
                decode(sent['raw'])
            except Rejected:
                pass
            else:
                raise AssertionError('ordinary transfer route accepted protocol transaction')

        assert (await post(buyer.request()))['status'] == 'unregistered'
        assert (await http.get('/v1/status')).json()['lab'] is True
        bad = await http.post('/v1/protocol/check', content=b'{"action":"connect","action":"connect"}',
                              headers={'content-type': 'application/json'})
        assert bad.status_code == 400
        assert (await http.post('/v1/protocol/check', json=buyer.request(),
                                headers={'origin': 'http://127.0.0.1:4178'})).status_code == 403
        # Change only the reported state. Never enable the node's network.
        unaltered = wallet.reader.call
        def connected(method, *args):
            if method == 'getnetworkinfo':
                return dict(networkactive=True, connections=1)
            return unaltered(method, *args)
        with patch.object(wallet.reader, 'call', connected):
            await post(buyer.request(), failure='NETWORK')
        await post(dict(buyer.request(), origin='https://invalid.test'), failure='INVALID')
        await post(dict(buyer.request(), refundPublicKey=buyer.owner.pubkey.hex()), failure='MISMATCH')
        mine(104)
        amount = 2_000_000
        change = p2pqh(operator.pubkey)
        base = call('getblock', call('getblockhash', 1), 1)['tx'][0]
        reward = Coin(base, 0, TxOutput(5_000_000_000, change))
        outs = [TxOutput(CREDENTIAL + FEE, p2pqh(p.owner.pubkey)) for p in (buyer, seller)]
        outs += [TxOutput(amount + 4 * FEE, p2pqh(buyer.owner.pubkey))]
        outs += [TxOutput(reward.value - sum(o.amount for o in outs) - FEE, change)]
        source = fund(reward, operator, outs, FEE)
        client.broadcast(source)
        mine()
        seller_tx = seller.account.register(Coin.at(source, 1), seller.owner, FEE)
        client.broadcast(seller_tx)
        coin = Coin.at(source)
        reg = buyer.account.register(coin, buyer.owner, FEE)
        req = buyer.request(registration=payload(reg, coin))
        await submit(req, reg, coin)
        assert (await post(buyer.request()))['status'] == 'pending'
        mine()
        actual = await post(buyer.request())
        assert actual['status'] == 'active' and actual['did'] == reg.txid
        assert actual['address'] == script_address(buyer.account.redeem)
        registration_block = actual['tip']
        await post(req, failure='IDENTITY')
        print('PASS registration, pending, active, replay and account routing')

        terms = sha256(b'lab-terms')
        coin = Coin.at(source, 2)
        outs = [TxOutput(amount + 2 * FEE, buyer.account.lock),
                TxOutput(FEE, p2pqh(buyer.owner.pubkey)), TxOutput(0, Record.data_hash(terms).script)]
        prep = fund(coin, buyer.owner, outs, FEE)
        req = buyer.request('signFunding', **payload(prep, coin, termsHash=terms.hex()))
        other = dict(req['params'], prevout=dict(req['params']['prevout'], amount=coin.value+1))
        await post(dict(req, params=other), failure='MISMATCH')
        wrong = Transaction((coin.input(),), (outs[0], TxOutput(FEE, change), outs[2]))
        await post(buyer.request('signFunding', **payload(wrong, coin, termsHash=terms.hex())),
                   failure='MISMATCH')
        await submit(req, prep, coin)
        mine()
        acc = (await http.get('/v1/wallet/' + actual['address'])).json()
        assert acc['available'] == amount + 2 * FEE and acc['utxos'][0]['txid'] == prep.txid
        print('PASS funding, original UTXO, change restrictions and P2SH32 balance')

        coin = Coin.at(prep)
        h = call('getblockcount') + 1
        claim = sha256(operator.pubkey)
        refund_key = sha256(agent.refunder.pubkey)
        secret_hash = sha256(b'lab-secret')
        pay = Payment(h, claim, refund_key, buyer.account.lock, secret_hash,
                      (TxOutput(amount, seller.account.lock),), FEE)
        p = dict(block=h, claimant=claim.hex(), refundKey=refund_key.hex(), amount=amount,
                 refundAccount=desc(buyer.account), sellerAccount=desc(seller.account),
                 fee=FEE, secretHash=secret_hash.hex(), wait=6, margin=36)
        lock = pay.create(coin, buyer.owner, FEE, account=buyer.account)
        req = buyer.request('signLock', **payload(lock, coin, termsHash=terms.hex(), payment=p))
        await post(dict(req, params=dict(req['params'], termsHash=sha256(b'other').hex())), failure='MISMATCH')
        for forged in [dict(wait=7), dict(refundAccount=desc(agent.account)),
                       dict(refundKey=buyer.account.keys[1].hex()), dict(claimant=seller.account.keys[2].hex())]:
            await post(dict(req, params=dict(req['params'], payment=dict(p, **forged))), failure='MISMATCH')
        try:
            wallet.protocol(dict(req, raw=prep.serialize().hex()), 'preflight')
        except Rejected as e:
            assert e.code == 'MISMATCH'
        else:
            raise AssertionError('changed signed transaction accepted')
        await submit(req, lock, coin, buyer.account.redeem)
        mine()
        assert call('getblockcount') == h
        print('PASS exact lock, prior digest, four permissions and signature checks')

        coin = Coin.at(lock)
        refund = pay.refund(coin, agent.refunder)
        req = agent.request('signRefund', **payload(refund, coin, payment=p))
        await post(buyer.request('signRefund', **req['params']), failure='MISMATCH')
        await post(req, failure='EARLY')
        mine(35)
        await post(req, failure='EARLY')
        mine()
        await submit(req, refund, coin, pay.redeem)
        mine()
        assert call('getblockcount') == h + 37
        assert client.get_output(refund.txid, 0) == TxOutput(amount, buyer.account.lock)
        acc = (await http.get('/v1/wallet/' + actual['address'])).json()
        assert acc['available'] == amount
        wallet.index.db.close()
        restarted = Wallet.from_environment()
        assert restarted.protocol(buyer.request(), 'check')['did'] == reg.txid
        assert restarted.view(tid=refund.txid)['state'] == 'confirmed'
        assert restarted.index.reserved(lock.txid, 0)
        print('PASS independent refund key, H+36 reject, H+37 original principal and restart')

        call('invalidateblock', registration_block)
        rolled = restarted.protocol(buyer.request(), 'check')
        assert rolled['status'] in ('pending', 'unregistered') and rolled['did'] is None
        call('reconsiderblock', registration_block)
        restored = restarted.protocol(buyer.request(), 'check')
        assert restored['status'] == 'active' and restored['did'] == reg.txid
        print('PASS real node branch rollback and reactivation')

        # A local fault injection covers the indeterminate RPC case. The
        # transaction is not sent and the reservation must survive a restart.
        change_coin = Coin.at(source, 3)
        outs = (TxOutput(CREDENTIAL + FEE, p2pqh(agent.owner.pubkey)),
                TxOutput(change_coin.value - CREDENTIAL - 2 * FEE, change))
        draft = fund(change_coin, operator, outs, FEE)
        client.broadcast(draft)
        mine()
        coin = Coin.at(draft)
        reg2 = agent.account.register(coin, agent.owner, FEE)
        pending = dict(agent.request(registration=payload(reg2, coin)), raw=reg2.serialize().hex())
        attempts = []
        call_original = restarted.client.call

        def no_reply(method, *args):
            if method == 'sendrawtransaction':
                attempts.append(method)
                raise TimeoutError('lab fault')
            return call_original(method, *args)

        with patch.object(restarted.client, 'call', no_reply):
            try:
                restarted.protocol(pending, 'broadcast')
            except Rejected as e:
                assert e.code == 'UNAVAILABLE'
            else:
                raise AssertionError('ambiguous broadcast accepted')
        assert len(attempts) == 1 and reg2.txid not in call('getrawmempool')
        restarted.index.db.close()
        last = Wallet.from_environment()
        try:
            last.protocol(pending, 'broadcast')
        except Rejected as e:
            assert e.code == 'REPLAY'
        else:
            raise AssertionError('ambiguous broadcast repeated')
        assert reg2.txid not in call('getrawmempool')
        print('PASS simulated lost broadcast response, reservation survives restart and no resend')

        # The node validates the transaction, while RC2 also checks for a
        # disputed credential target in the verified active history.
        assert last.protocol(buyer.request(), 'check')['status'] == 'active'
        assert last.protocol(seller.request(), 'check')['status'] == 'active'
        change_coin = Coin.at(draft, 1)
        transfer = fund(change_coin, operator, (
            TxOutput(amount, seller.account.lock), TxOutput(FEE, change),
            TxOutput(change_coin.value - amount - 2 * FEE, change)), FEE)
        client.broadcast(transfer)
        mine()
        conflict = seller.account.transition(
            seller_tx.txid, buyer.account, Coin.at(seller_tx), Coin.at(transfer),
            Coin.at(transfer, 1), operator, FEE, phase='rotate',
            signers=(seller.owner, seller.secondary))
        client.broadcast(conflict)
        assert last.protocol(buyer.request(), 'check')['status'] == 'pending'
        mine()
        assert last.protocol(buyer.request(), 'check')['status'] == 'conflict'
        assert last.protocol(seller.request(), 'check')['status'] == 'conflict'
        last.index.db.close()
        print('PASS pending and confirmed identity conflict under actual node rotation')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(dir=os.environ['WALLET_TEST_TMP'], prefix='backend-node-') as folder:
        with node(Path(folder)) as client:
            ports()
            asyncio.run(run(client))
