"""Private pipe for verify-wallet-payment.cjs. No user wallet or existing RPC endpoints."""
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'market/community/rc2'))
from sandbox import Sandbox, node, temporary_root
from xchain import COIN, Transaction, address_script, script_address

VALUE = 1_000_000


def check(condition):
    if not condition:
        raise ValueError('invalid isolated test result')


class Fixture:
    def __init__(self, client, root):
        self.rpc = client
        self.offline()
        self.box = Sandbox(client, root)
        self.source = self.signed = self.sent = None
        self.confirmed = False

    def offline(self):
        net = self.rpc.call('getnetworkinfo')
        check(net['connections'] == 0 and net['networkactive'] is False)
        return net

    def setup(self, sender, recipient):
        check(self.source is None and sender != recipient)
        self.sender, self.recipient = sender, recipient
        self.scripts = [address_script(x) for x in (sender, recipient)]
        check(all(len(s) == 37 for s in self.scripts))
        market = next(iter(self.box.wallets.values())).account
        target = script_address(market.redeem)
        check(address_script(target) == market.lock)
        block, = self.rpc.call('generatetoaddress', 1, sender)
        self.source = self.rpc.call('getblock', block, 1)['tx'][0]
        self.box.mine(99)
        origin = self.rpc.call('gettxout', self.source, 0, True)
        check(origin['coinbase'] and origin['confirmations'] == 100)
        coin = self.rpc.get_output(self.source, 0)
        check(coin.script == self.scripts[0] and coin.amount == 50*COIN)
        self.value = coin.amount
        self.rate = int(max(self.offline()['relayfee'], self.rpc.call('getmempoolinfo')['mempoolminfee'])*COIN)
        check(self.rate == 1000)
        return dict(market=target, value=self.value, fee=(10+3783+2*46)*self.rate//1000)

    def read(self, address):
        # All relevant outpoints are known: one mined input, one transfer and one change.
        rpc = self.rpc
        check(address in (self.sender, self.recipient))
        buyer = address == self.sender
        rules = rpc.rules()
        height = rules['next_height']-1
        history, unspent = [], []
        pending = 0
        def credit(txid, vout, output, confirmed):
            nonlocal pending
            if not confirmed:
                pending += output.amount
            else:
                unspent.append(dict(txid=txid, vout=vout, amount=output.amount, script=output.script.hex()))

        def record(txid, delta, fee=None, to=None):
            tx = rpc.call('getrawtransaction', txid, True)
            n = tx.get('confirmations', 0)
            check(n > 0 or txid in rpc.call('getrawmempool'))
            history.append(dict(txid=txid, delta=delta, to=to, fee=fee, time=tx.get('blocktime'),
                                height=height+1-n if n else None, confirmations=n,
                                state='confirmed' if n else 'pending'))
            return n > 0

        if self.sent:
            fee = self.value - sum(o.amount for o in self.sent.outputs)
            confirmed = record(self.sent.txid, -(VALUE+fee) if buyer else VALUE,
                               fee if buyer else None, self.recipient if buyer else None)
            n = 1 if buyer else 0
            out = rpc.get_output(self.sent.txid, n)
            check(out == self.sent.outputs[n] and out.script == self.scripts[0 if buyer else 1])
            credit(self.sent.txid, n, out, confirmed)
        if buyer:
            check(record(self.source, self.value))
            out = rpc.get_output(self.source, 0)
            check((out is None) == bool(self.sent))
            if out:
                credit(self.source, 0, out, True)
        check(rpc.call('getbestblockhash') == rules['tip'])
        return dict(network=rules['network'], genesis=rules['genesis'], height=height, tip=rules['tip'],
                    address=address, available=sum(r['amount'] for r in unspent), pending=pending,
                    immature=0, feePerKb=self.rate, dust=3829, history=history, utxos=unspent)

    def submit(self, op, raw):
        check(self.source and not self.sent and isinstance(raw, str) and len(raw) < 10000)
        tx = Transaction.parse(bytes.fromhex(raw))
        check(tx.serialize().hex() == raw and len(tx.inputs) == 1 and len(tx.outputs) == 2)
        check((tx.inputs[0].txid, tx.inputs[0].vout) == (self.source, 0))
        to, change = tx.outputs
        check(to.amount == VALUE and to.script == self.scripts[1] and change.script == self.scripts[0])
        check(self.value - to.amount - change.amount == len(tx.serialize()) == 3885)
        if op == 'preflight':
            check(not self.signed and self.rpc.preflight(tx)['allowed'] is True)
            check(not self.rpc.call('getrawmempool'))
            self.signed = tx
        else:
            check(op == 'broadcast' and tx == self.signed)
            self.offline()
            check(self.rpc.broadcast(tx) == tx.txid)
            check(self.rpc.call('getrawmempool') == [tx.txid])
            self.sent = tx
        return dict(txid=tx.txid)

    def confirm(self):
        check(self.sent and not self.confirmed)
        self.box.mine()
        tx = self.sent
        rpc = self.rpc
        check(not rpc.call('getrawmempool'))
        check(rpc.call('getrawtransaction', tx.txid, False, rpc.call('getbestblockhash')) == tx.serialize().hex())
        for pool in (True, False):
            outputs = rpc.get_outputs([(self.source, 0), (tx.txid, 0), (tx.txid, 1)], include_mempool=pool)
            check(outputs == (None, *tx.outputs))
        check(rpc.call('verifychain', 4, 0) is True)
        self.offline()
        self.confirmed = True
        return dict(height=rpc.call('getblockcount'), amount=tx.outputs[0].amount, change=tx.outputs[1].amount)

    def request(self, data):
        self.offline()
        op = data['op']
        if op == 'setup':
            return self.setup(data['sender'], data['recipient'])
        if op == 'read':
            return self.read(data['address'])
        if op == 'confirm':
            return self.confirm()
        return self.submit(op, data['raw'])


def main():
    with temporary_root() as tmp, node(ROOT/'.runtime/node/src/bitcoind', tmp) as rpc:
        fixture = Fixture(rpc, tmp)
        try:
            for line in sys.stdin:
                response = fixture.request(json.loads(line))
                print(json.dumps(response), flush=True)
        finally:
            fixture.box.chain.close()
    check(not tmp.exists())


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # Only the location is safe to log, never RPC diagnostics or request contents.
        tb = error.__traceback__
        while tb.tb_next and tb.tb_next.tb_frame.f_code.co_filename == __file__:
            tb = tb.tb_next
        print(json.dumps(dict(failure=tb.tb_lineno)), flush=True)
        sys.exit(1)
