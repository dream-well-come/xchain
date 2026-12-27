"""Loopback-only JSON-RPC client. Authentication stays in the node cookie."""
import base64
from decimal import Decimal
from http.client import HTTPConnection, HTTPException
from itertools import count
import json
from pathlib import Path
import re

from .network import get_network, check_rules, NetworkError
from .transaction import COIN, Transaction, TxInput, TxOutput


class RPCError(RuntimeError):
    def __init__(self, code, message):
        self.code = code
        super().__init__(f"{code}: {message}")


def _hash(value):
    if not isinstance(value, str) or not re.fullmatch('[0-9a-f]{64}', value):
        raise RPCError('response', 'invalid block or transaction identifier')
    return value


def _result(data, request_id, status):
    if (not isinstance(data, dict) or type(data.get('id')) is not int
            or data['id'] != request_id):
        raise RPCError('response', 'unexpected node response')
    error = data.get('error')
    if isinstance(error, dict):
        raise RPCError(error.get("code"), error.get("message"))
    if error is not None or status != 200 or 'result' not in data:
        raise RPCError(status, 'no result from node')
    return data['result']


def _output(output):
    if output is None:
        return None
    if not isinstance(output, dict) or output.get("tokenData") is not None:
        raise ValueError("expected a native coin output")
    amount = output['value']
    if type(amount) not in (Decimal, int) or amount*COIN != int(amount*COIN):
        raise ValueError("invalid coin amount")
    return TxOutput(int(amount*COIN), bytes.fromhex(output['scriptPubKey']['hex']))


class Client:
    """One connection per call; no automatic retries of broadcasts."""
    def __init__(self, port, *, cookie, network='xctest2', timeout=30, genesis=None):
        self.network = get_network(network).name
        if type(port) is not int or not 0 < port < 65536:
            raise ValueError("invalid RPC port")
        self.port = port
        self.cookie = Path(cookie)
        self.timeout = timeout
        self.genesis = genesis
        self._ids = count(1)

    def call(self, method, *args):
        """Low-level node call. For broadcasting, prefer broadcast() with rules checks."""
        request_id = next(self._ids)
        query = dict(jsonrpc='1.0', id=request_id, method=method, params=args)
        data, status = self._post(query, method)
        return _result(data, request_id, status)

    def _post(self, query, method):
        body = json.dumps(query, allow_nan=False).encode("utf-8")
        token = self.cookie.read_bytes().strip()
        if not token.startswith(b'__cookie__:') or len(token) <= 11:
            raise RPCError('cookie', 'invalid node authentication cookie')
        headers = {'Content-Type': 'application/json',
                   'Authorization': 'Basic ' + base64.b64encode(token).decode('ascii')}
        conn = HTTPConnection('127.0.0.1', self.port, timeout=self.timeout)
        try:
            conn.request('POST', '/', body, headers)
            response = conn.getresponse()
            if response.status == 401:
                raise RPCError(401, 'node authentication rejected')
            try:
                data = json.loads(response.read(), parse_float=Decimal)
            except (ValueError, UnicodeDecodeError):
                raise RPCError(response.status, 'invalid JSON response') from None
        except (OSError, HTTPException) as exc:
            raise ConnectionError(f"RPC transport failed for {method}; check node before retry") from exc
        finally:
            conn.close()
        return data, response.status

    def _read_many(self, method, params, view=None):
        """Read-only batches. No cache or retry. Bind each POST to one observed tip."""
        if method not in ('getblockhash', 'getblock', 'getrawtransaction', 'gettxout'):
            raise ValueError('unsupported batch method')
        guard = [('getxchainrules', ())]
        if self.genesis is not None:
            guard.append(('getblockhash', (0,)))
        results = []
        for start in range(0, len(params), 256):
            jobs = guard + [(method, p) for p in params[start:start+256]] + [('getbestblockhash', ())]
            query = [dict(jsonrpc='1.0', id=next(self._ids), method=m, params=p) for m, p in jobs]
            rows, status = self._post(query, method)
            if not isinstance(rows, list) or len(rows) != len(query):
                raise RPCError('response', 'incomplete batch')
            by_id = {}
            for row in rows:
                if (not isinstance(row, dict) or type(row.get('id')) is not int
                        or row['id'] in by_id):
                    raise RPCError('response', 'invalid batch id')
                by_id[row['id']] = row
            def result(item):
                return _result(by_id.get(item['id']), item['id'], status)
            rules = check_rules(result(query[0]), self.network)
            genesis = _hash(rules.get('genesis'))
            if self.genesis is not None and (genesis != self.genesis or result(query[1]) != genesis):
                raise NetworkError('unexpected genesis')
            tip = _hash(rules.get('tip'))
            height = rules.get('next_height')
            if type(height) is not int or height < 1:
                raise RPCError('response', 'missing next block height')
            current = (rules['network'], genesis, tip, height)
            if result(query[-1]) != tip or (view is not None and view != current):
                raise RPCError('tip-changed', 'chain view changed; discard the entire batch')
            view = current
            results.extend(result(item) for item in query[len(guard):-1])
        return view, results

    def rules(self):
        rules = check_rules(self.call('getxchainrules'), self.network)
        if self.genesis is not None and self.call('getblockhash', 0) != self.genesis:
            raise NetworkError("unexpected genesis")
        return rules

    def get_output(self, txid, vout, *, include_mempool=True):
        """Fetch a spendable native output. None means absent/spent in this view."""
        point = TxInput(txid, vout)
        self.rules()
        return _output(self.call('gettxout', point.txid, point.vout, include_mempool))

    def get_outputs(self, points, *, include_mempool=True):
        """Return one TxOutput or None per (txid, vout), in caller order.

        A stable chain tip does not freeze the mempool. None alone cannot prove
        settlement, expiry, or safety of another payment.
        """
        if type(include_mempool) is not bool:
            raise ValueError('expected a boolean include_mempool')
        refs = [TxInput(txid, n) for txid, n in points]
        args = [(point.txid, point.vout, include_mempool) for point in refs]
        view, rows = self._read_many('gettxout', args)
        for row in rows:
            if row is not None and (not isinstance(row, dict) or row.get('bestblock') != view[2]):
                raise RPCError('tip-changed', 'unanchored output; discard the entire batch')
        return tuple(map(_output, rows))

    def get_block_txs(self, height):
        """Return a block as in get_blocks(), including its coinbase."""
        return self.get_blocks([height])[0]

    def get_blocks(self, heights):
        """Read increasing positive heights on the active chain, in block order.

        Pin raw transactions to their block. A missing or unsupported transaction
        fails the whole read. Never advance a scan past an incomplete result.
        """
        heights = tuple(heights)
        if (any(type(h) is not int or h < 1 for h in heights)
                or any(a >= b for a, b in zip(heights, heights[1:]))):
            raise ValueError('expected increasing positive block heights')
        if not heights:
            return ()
        view, hashes = self._read_many('getblockhash', [(h,) for h in heights])
        _, meta = self._read_many('getblock', [(_hash(b), 1) for b in hashes], view)
        network, genesis, tip, next_height = view
        known = {0: genesis, next_height-1: tip}
        requests = []
        for height, block_hash, row in zip(heights, hashes, meta):
            if (not isinstance(row, dict) or row.get('hash') != block_hash
                    or height >= next_height or row.get('height') != height
                    or row.get('confirmations') != next_height - height
                    or not isinstance(row.get('tx'), list) or not row['tx']
                    or row.get('nTx') != len(row['tx'])):
                raise RPCError('response', 'unexpected block metadata')
            previous = _hash(row.get('previousblockhash'))
            if known.get(height-1, previous) != previous or known.get(height, block_hash) != block_hash:
                raise RPCError('response', 'disconnected block')
            known[height] = block_hash
            requests.extend((_hash(txid), False, block_hash) for txid in row['tx'])
        _, raw = self._read_many('getrawtransaction', requests, view)
        data = iter(raw)
        blocks = []
        for row in meta:
            transactions = []
            for txid in row['tx']:
                tx = Transaction.parse(bytes.fromhex(next(data)))
                if tx.txid != txid:
                    raise RPCError('response', 'transaction and block disagree')
                transactions.append(tx)
            blocks.append(dict(height=row['height'], block_hash=row['hash'],
                               previous_hash=row['previousblockhash'], transactions=tuple(transactions),
                               network=network, genesis=genesis, tip=tip))
        return tuple(blocks)

    def status(self, tx: Transaction, *, block_hash=None):
        """Report local inclusion separately from the final possible block height.

        An unindexed transaction not found by this node stays unknown. Missing
        data must never be interpreted as a refund, a settlement or a safe retry.
        """
        rules = self.rules()
        txid = tx.txid
        args = [txid, True]
        if block_hash is not None:
            args.append(block_hash)
        try:
            row = self.call('getrawtransaction', *args)
        except RPCError as exc:
            if exc.code != -5:
                raise
            row = None
        if self.call('getbestblockhash') != rules['tip']:
            raise RPCError('tip-changed', 'chain view changed; query status again')
        state, confirmations = 'unknown', 0
        if row is not None:
            if row.get('txid') != txid or row.get('hex') != tx.serialize().hex():
                raise RPCError('response', 'unexpected transaction data')
            if row.get('in_active_chain') is False:
                state = 'detached'
            elif row.get('confirmations', 0) > 0:
                state, confirmations = 'confirmed', row['confirmations']
            elif not row.get('blockhash'):
                state = 'pending'
        return dict(state=state, confirmations=confirmations, tip=rules['tip'],
                    past_expiry=bool(tx.expiry and rules['next_height'] > tx.expiry))

    def preflight(self, tx: Transaction):
        rules = self.rules()
        if tx.expiry and tx.expiry < rules['next_height']:
            raise ValueError("transaction has expired")
        data = tx.serialize()
        if len(data) > rules['standard_transaction_bytes']:
            raise ValueError("above this node's relay policy; use a large-transaction node")
        check = self.call('testmempoolaccept', [data.hex()])
        if not isinstance(check, list) or len(check) != 1 or check[0].get('txid') != tx.txid:
            raise RPCError('preflight', 'wrong transaction returned')
        return check[0]

    def broadcast(self, tx: Transaction):
        check = self.preflight(tx)
        if check.get('allowed') is not True:
            raise RPCError('policy', check.get('reject-reason', 'rejected'))
        txid = self.call('sendrawtransaction', tx.serialize().hex())
        if txid != tx.txid:
            raise RPCError("broadcast", "unexpected transaction id; check node before retry")
        return txid
