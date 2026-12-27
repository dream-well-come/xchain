"""Inspect one native-coin output on a small isolated RC2 chain. No signing."""
import argparse
import json

from xchain import Client, NetworkError, RPCError, TxInput
from xchain.protocol import ProtocolIndex


GENESIS = '514f3100cc9c337459762a37d658d8c646fadc1b9aa57a282ab6372f00f24d9e'


def isolated(client):
    info = client.call('getnetworkinfo')
    if info.get('networkactive') is not False or info.get('connections') != 0:
        raise NetworkError('expected a disconnected test node')


def inspect_output(client, txid, vout):
    """Rebuild confirmed history. Do not infer refunds, signing rights or nonpayment."""
    point = TxInput(txid, vout)
    if client.network != 'xctest2' or client.genesis != GENESIS:
        raise NetworkError('expected RC2 private xctest2')
    isolated(client)
    rules = client.rules()
    end = rules['next_height']
    if end <= 1:
        raise RPCError('no-history', 'no confirmed blocks after genesis')
    index = ProtocolIndex(network=client.network, complete=True)
    source = None
    for start in range(1, end, 32):
        for b in client.get_blocks(range(start, min(start+32, end))):
            if b['tip'] != rules['tip'] or b['genesis'] != GENESIS:
                raise RPCError('tip-changed', 'restart the read on a stable chain')
            index.connect_block(b['height'], b['block_hash'], b['transactions'],
                                b['previous_hash'], network=b['network'])
            for tx in b['transactions']:
                if tx.txid == point.txid and vout < len(tx.outputs):
                    source = tx.outputs[vout]
    evidence = index.output_evidence(point.txid, vout)
    unspent, = client.get_outputs([(point.txid, vout)], include_mempool=False)
    if (index.tip != (end-1, rules['tip']) or client.rules()['tip'] != rules['tip']):
        raise RPCError('tip-changed', 'restart the read on a stable chain')
    isolated(client)
    if ((evidence['status'] == 'unspent' and (unspent is None or source != unspent))
            or (evidence['status'] == 'spent' and unspent is not None)):
        raise RPCError('disagreement', 'node and replay disagree; investigate before acting')
    return dict(evidence=evidence, source_amount=source.amount if source is not None else None,
                node_unspent_amount=unspent.amount if unspent is not None else None,
                missing_protocol_records=len(index.missing), mempool_checked=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', required=True, type=int)
    parser.add_argument('--cookie', required=True, help='local path only')
    parser.add_argument('--txid', required=True)
    parser.add_argument('--vout', required=True, type=int)
    args = parser.parse_args()
    client = Client(args.port, cookie=args.cookie, network='xctest2', genesis=GENESIS)
    print(json.dumps(inspect_output(client, args.txid, args.vout), indent=2))
