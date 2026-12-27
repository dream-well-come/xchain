"""Start a new loopback-only rehearsal node and compare SDK/RPC/CLI bytes."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time

import xchain
from xchain import Client, Key, Transaction, TxInput, TxOutput, RPCError, COIN
from xchain import address, p2pqh, script_address, p2sh32, TX_EXPIRY_VERSION


def require(check, why):
    if not check:
        raise RuntimeError(why)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def verify_node(client, bindir, datadir, port):
    call = client.call
    rules = client.rules()
    require(rules['next_height'] == 1, "expected clean genesis")
    mine, dest = Key.generate(), Key.generate()
    mine_addr, dest_addr = address(mine.pubkey), address(dest.pubkey)
    for addr, script in [(mine_addr, p2pqh(mine.pubkey)),
                         (script_address(p2pqh(dest.pubkey)), p2sh32(p2pqh(dest.pubkey)))]:
        info = call('validateaddress', addr)
        require(info.get('isvalid') and info.get('scriptPubKey') == script.hex(), "address mismatch")
    report = dict(network=rules['network'], profile=rules['profile'], sdk=xchain.__version__,
                  installed=Path(xchain.__file__).is_relative_to(Path(sys.prefix)),
                  genesis=call('getblockhash', 0), node_sha256=sha((bindir/'bitcoind').read_bytes()),
                  signature_context=rules['signature_context'], address=['P2PQH','P2SH32'], cases=[])
    require(report['installed'], 'run the verifier from an isolated installation')
    mined = call('generatetoaddress', 102, mine_addr)
    require(len(mined) == 102 and call('getblockcount') == 102, "incomplete warmup")

    def invoke(program, *args):
        return subprocess.check_output([str(bindir/program), '-xctest2', *args],
                                       timeout=30, text=True).strip()

    submitted = []
    for i, deadline in enumerate((None, 0, 103)):
        source = call('getblock', mined[i], 2)['tx'][0]
        txid = source['txid']
        received = next(v for v in source['vout'] if v['scriptPubKey']['hex'] == p2pqh(mine.pubkey).hex())
        prev = TxOutput(int(received['value']*COIN), p2pqh(mine.pubkey))
        require(prev.amount == 50*COIN, "unexpected block reward")
        require(client.get_output(txid, received['n']) == prev, "previous output mismatch")
        n = received['n']
        out = TxOutput(prev.amount - 20000, p2pqh(dest.pubkey))
        amount = f'{out.amount//COIN}.{out.amount%COIN:08d}'
        seq = 0xfffffffe
        version = 2 if deadline is None else TX_EXPIRY_VERSION
        tx = Transaction([TxInput(txid, n, sequence=seq)], [out],
                         locktime=102, expiry=deadline or 0, version=version)
        encoded = tx.serialize().hex()
        rpc_args = [[dict(txid=txid, vout=n, sequence=seq)], {dest_addr: amount}, 102]
        if deadline is not None:
            rpc_args.append(deadline)
        raw_rpc = call("createrawtransaction", *rpc_args)
        raw_cli = invoke('bitcoin-cli', '-datadir=' + str(datadir), '-rpcconnect=127.0.0.1',
                         '-rpcport=' + str(port), 'createrawtransaction',
                         *(json.dumps(x) for x in rpc_args))
        require(raw_rpc == encoded == raw_cli, "RPC/CLI bytes differ")
        require(invoke('bitcoin-tx', encoded) == encoded, "bitcoin-tx re-encoding mismatch")
        require(Transaction.parse(bytes.fromhex(raw_rpc)) == tx, "SDK decoding mismatch")
        # Omitting expiry selects legacy bytes. Explicit expiry=0 still selects the extension.
        encoding_arg = 'nversion=2' if deadline is None else f'expiry={deadline}'
        manual = invoke('bitcoin-tx', '-create', encoding_arg, 'locktime=102',
                        f'in={txid}:{n}:{seq}', f'outaddr={amount}:{dest_addr}')
        require(manual == encoded, f"bitcoin-tx construction mismatch for {encoding_arg}")
        signed = tx.sign(0, prev, mine)
        decoded = call('decoderawtransaction', signed.serialize().hex())
        require(decoded['txid'] == signed.txid and decoded.get('expiryheight') == deadline,
                'signed transaction decode mismatch')
        require(client.broadcast(signed) == signed.txid, 'broadcast mismatch')
        require(client.status(signed)['state'] == 'pending', 'pending state')
        submitted.append(signed)
        report['cases'].append(dict(version=version, expiry=deadline, unsigned_sha256=sha(tx.serialize()),
                                    signed_txid=signed.txid, size=len(signed.serialize()), fee=tx.fee([prev]),
                                    sdk_rpc_cli_equal=True, bitcoin_tx_roundtrip=True,
                                    bitcoin_tx_create=True,
                                    bitcoin_tx_create_sha256=sha(bytes.fromhex(manual))))
    block = call('generatetoaddress', 1, mine_addr)[0]
    confirmed = call('getblock', block)
    require(confirmed['height'] == 103, "unexpected block height")
    for signed, case in zip(submitted, report['cases']):
        current = client.status(signed, block_hash=block)
        require(current['state'] == 'confirmed' and current['confirmations'] == 1
                and current['past_expiry'] == bool(signed.expiry), 'confirmed state')
        case.update(pending_then_confirmed=True)
        require(case['signed_txid'] in confirmed['tx'], 'missing confirmation')
        payment = call('gettxout', case['signed_txid'], 0)
        require(payment['value'] * COIN == 50*COIN - 20000 and
                payment['scriptPubKey']['hex'] == p2pqh(dest.pubkey).hex(), 'output amount or payee')
    require(not call('getrawmempool'), 'unexpected pending transactions')
    call('invalidateblock', block)
    for signed in submitted:
        require(client.status(signed, block_hash=block)['state'] == 'detached', 'detached state')
    call('reconsiderblock', block)
    for signed in submitted:
        require(client.status(signed, block_hash=block)['state'] == 'confirmed', 'reconfirmation')
    require(not call('getrawmempool'), 'unexpected pending transactions after reattach')
    report.update(detach_and_reattach=True, confirmed_height=103, block=block, mempool_empty=True,
                  receipt_utc=datetime.now(timezone.utc).isoformat())
    return report


def run(bindir, parent):
    os.umask(0o077)
    state = Path(tempfile.mkdtemp(prefix="sdk-", dir=parent))
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    args = [str(bindir/'bitcoind'), '-xctest2', '-datadir=' + str(state), '-listen=0',
            '-connect=0', '-dnsseed=0', '-dns=0', '-discover=0',
            '-onlynet=ipv4', '-rpcbind=127.0.0.1', '-rpcallowip=127.0.0.1',
            '-rpcport=' + str(port), '-server=1', '-par=2', '-dbcache=64']
    client = Client(port, cookie=state/'xctest2'/'.cookie', timeout=180)
    with (state/'node.log').open('xb') as log:
        node = subprocess.Popen(args, stdout=log, stderr=subprocess.STDOUT)
        ready = False
        try:
            for _ in range(600):
                if node.poll() is not None:
                    raise RuntimeError(f'node startup failed; see {state}/node.log')
                try:
                    client.rules()
                    ready = True
                    break
                except (OSError, RPCError):
                    time.sleep(0.1)
            require(ready, "node not ready")
            client.call('setnetworkactive', False)
            require(not client.call('getnetworkinfo')['networkactive'], "expected networking disabled")
            result = verify_node(client, bindir, state, port)
        finally:
            if node.poll() is None:
                node.terminate()
            node.wait(timeout=60)
    require(node.returncode == 0, "node shutdown failed")
    return dict(result, clean_shutdown=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bin', type=Path, required=True, help="directory of the three node binaries")
    parser.add_argument('--work', type=Path, required=True, help="existing isolated working directory")
    args = parser.parse_args()
    print(json.dumps(run(args.bin.resolve(), args.work.resolve()), indent=2))
