"""Offline RC2 regression for a conflicted mixed spend and isolated manual mode."""
import os
from pathlib import Path
import tempfile
from unittest.mock import patch

from xchain import Key, TxOutput, address, p2pqh, script_address
from xchain.protocol import Coin
from server.service import Rejected, Wallet
from test_protocol_lab import Person, node
from test_unified_lab import signed


def run(client):
    rpc = client.call
    assert rpc('getnetworkinfo')['networkactive'] is False and not rpc('getpeerinfo')
    owner, ordinary, recipient, miner = Person(), Key.generate(), Key.generate(), Key.generate()
    account = script_address(owner.account.redeem)
    ordinary_address = address(ordinary.pubkey)
    mining = address(miner.pubkey)
    target = p2pqh(recipient.pubkey)
    wallet = Wallet.from_environment()

    def mine_to(destination):
        block = rpc('generatetoaddress', 1, destination)[0]
        tid = rpc('getblock', block, 1)['tx'][0]
        return Coin(tid, 0, client.get_output(tid, 0))

    def transfer(inputs):
        total = sum(coin.value for coin, _, _ in inputs)
        size = len(signed(inputs, [TxOutput(total, target)]).serialize())
        return signed(inputs, [TxOutput(total-size, target)])

    def submit(tx, broadcast=True):
        result = wallet.submit(tx.serialize().hex(), broadcast)
        assert result['txid'] == tx.txid

    def combined():
        return wallet.view(address=ordinary_address, account=account, daily=owner.account.keys[0].hex())

    # At height 101 only B is exactly at the maturity boundary.
    a = mine_to(account)
    b = mine_to(ordinary_address)
    head = rpc('generatetoaddress', 99, mining)[-1]
    assert combined()['available'] == a.value + b.value
    a_input = (a, owner.owner, owner.account)
    b_input = (b, ordinary, None)
    both, use_a, use_b = (transfer(group) for group in ([a_input, b_input], [a_input], [b_input]))
    submit(both)
    assert wallet.view(tid=both.txid)['state'] == 'pending'
    rpc('invalidateblock', head)
    assert both.txid not in rpc('getrawmempool')
    assert wallet.view(tid=both.txid)['state'] in ('unknown', 'detached')
    assert wallet.index.reserved(b.txid, 0)
    client.broadcast(use_a)
    assert wallet.view(tid=use_a.txid)['state'] == 'pending'
    assert wallet.index.reserved(b.txid, 0)
    conflict_head = rpc('generatetoaddress', 1, mining)[0]
    view = combined()
    assert next(e for e in view['history'] if e['txid']==both.txid)['superseded']
    assert view['available'] == b.value and [c['txid'] for c in view['utxos']] == [b.txid]
    assert wallet.view(address=ordinary_address)['available'] == b.value
    assert wallet.index.reserved(a.txid, 0) and not wallet.index.reserved(b.txid, 0)
    submit(use_b, False)
    rpc('invalidateblock', conflict_head)
    assert combined()['available'] == 0 and wallet.index.reserved(b.txid, 0)
    rpc('reconsiderblock', conflict_head)
    assert combined()['available'] == b.value
    wallet.index.db.close()
    wallet = Wallet.from_environment()
    assert combined()['available'] == b.value
    submit(use_b, False)
    submit(use_b)
    submit(use_b)
    rpc('generatetoaddress', 1, mining)
    assert combined()['available'] == 0
    assert wallet.view(tid=use_b.txid)['state'] == 'confirmed'
    print('PASS confirmed conflict releases only the unspent input, with rollback, restart and reuse')
    wallet.index.db.close()


def manual(client):
    rpc = client.call
    miner = Key.generate()
    dest = p2pqh(Key.generate().pubkey)
    wallet = Wallet.from_environment()
    blocks = rpc('generatetoaddress', 102, address(miner.pubkey))

    def transfer(block):
        tid = rpc('getblock', block, 1)['tx'][0]
        coin = Coin(tid, 0, client.get_output(tid, 0))
        return signed([(coin, miner, None)], [TxOutput(coin.value-3839, dest)])

    first, second = map(transfer, blocks[:2])
    with patch.dict(os.environ, WALLET_R8_MANUAL='1'):
        raw = first.serialize().hex()
        wallet.submit(raw, True)
        assert wallet.submit(raw, True)['txid'] == first.txid
        for broadcast in (False, True):
            try:
                wallet.submit(second.serialize().hex(), broadcast)
            except Rejected as exc:
                assert exc.status == 409 and '本机确认' in exc.message
            else:
                raise AssertionError('second pending transaction accepted in isolated manual mode')
        assert rpc('getrawmempool') == [first.txid]
        assert not wallet.index.submitted(second.txid)
    with patch.dict(os.environ, WALLET_R8_MANUAL='0'):
        assert wallet.submit(second.serialize().hex(), False)['txid'] == second.txid
    rpc('generatetoaddress', 1, address(miner.pubkey))
    with patch.dict(os.environ, WALLET_R8_MANUAL='1'):
        assert wallet.submit(second.serialize().hex(), True)['txid'] == second.txid
        assert wallet.submit(raw, True)['txid'] == first.txid
        assert rpc('getrawmempool') == [second.txid]
    print('PASS manual lab serializes different transfers and accepts exact retries')
    wallet.index.db.close()


if __name__ == '__main__':
    for scenario in (run, manual):
        with tempfile.TemporaryDirectory(dir=os.environ['WALLET_TEST_TMP'], prefix='transfer-') as d:
            with node(Path(d)) as isolated:
                scenario(isolated)
