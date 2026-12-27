"""Pinned RC2 team reader plus a tightly scoped, already-signed payment path."""
import os
from pathlib import Path
import re
import threading

from xchain import Client, Transaction, address_script, p2pqh
from xchain.crypto import verify
from xchain.team import TeamReader, GENESIS, CHECKPOINT
from xchain.transaction import FINAL
from .ledger import Index, MATURITY, MAX_SAFE, pq, require, units, verified_output

TEAM = '59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6'
DUST = 3829  # RC2 policy: 3783-byte P2PQH spend + 46-byte output.
LIMIT = 100_000
UNAVAILABLE = "节点暂不可用、记录不一致或正在同步，请稍后刷新。"


class Rejected(Exception):
    def __init__(self, message, status=400):
        self.message, self.status = message, status
        super().__init__(message)


def check(ok, message, status=400):
    if not ok:
        raise Rejected(message, status)


def checked_json(value):
    if type(value) is int:
        require(abs(value) <= MAX_SAFE)
    elif isinstance(value, dict):
        for item in value.values():
            checked_json(item)
    elif isinstance(value, list):
        for item in value:
            checked_json(item)
    else:
        require(value is None or type(value) in (bool, str))
    return value


def decode(raw):
    check(type(raw) is str and 0 < len(raw) <= LIMIT * 2 and len(raw) % 2 == 0
          and re.fullmatch('[0-9a-fA-F]+', raw), "交易编码或大小有误。")
    try:
        data = bytes.fromhex(raw)
        tx = Transaction.parse(data)
    except (ValueError, TypeError, OverflowError):
        raise Rejected("无法解析原生币交易。") from None
    check(tx.serialize() == data and tx.version == 2 and not tx.locktime
          and 1 <= len(tx.outputs) <= 2 and len(tx.inputs) <= 26
          and all(pq(o.script) and o.amount >= DUST for o in tx.outputs),
          "仅支持普通原生币转账，请检查输出金额和交易类型。")
    for item in tx.inputs:
        script = item.script
        check(item.sequence == FINAL and len(script) == 3740
              and script[:3] == b'\x4d\x75\x09' and script[2423] == 0x41
              and script[2424:2428] == b'\x4d\x21\x05\x01',
              "输入签名格式不支持。")
    own = p2pqh(tx.inputs[0].script[2427:])
    check(all(p2pqh(v.script[2427:]) == own for v in tx.inputs)
          and tx.outputs[0].script != own and (len(tx.outputs) == 1 or tx.outputs[1].script == own),
          "仅允许同一地址付款，收款地址须不同，找零须回原址。")
    return tx


class Wallet:
    def __init__(self, reader, client, index):
        self.reader, self.client, self.index = reader, client, index
        self.lock = threading.Lock()

    @classmethod
    def from_environment(cls):
        port = int(os.environ['WALLET_NODE_PORT'])
        peer = int(os.environ['WALLET_PEER_PORT'])
        cookie = Path(os.environ['WALLET_COOKIE'])
        db = os.getenv('WALLET_DB', ':memory:')
        require(cookie.is_absolute() and (db == ':memory:' or Path(db).is_absolute()))
        return cls(TeamReader(port, cookie=cookie, peer_port=peer, timeout=5),
                   Client(port, cookie=cookie, genesis=GENESIS, timeout=5), Index(db))

    def status(self):
        rules = self.reader.rules()
        require(rules['genesis'] == GENESIS and rules['network'] == 'xctest2')
        require(rules['next_height'] > 2073 and self.reader.call('getblockhash',2073)==TEAM)
        rate = max(1000, units(self.client.call('getmempoolinfo')['mempoolminfee']))
        require(rate <= 100_000)
        return checked_json(dict(network='xctest2', teamAnchor=TEAM, genesis=GENESIS, checkpoint=CHECKPOINT,
                                 height=rules['next_height'] - 1, tip=rules['tip'],
                                 feePerKb=rate, dust=DUST))

    def view(self, *, address=None, tid=None):
        script = None
        if address is not None:
            try:
                script = address_script(address, 'xctest2')
            except ValueError:
                raise Rejected("无效的 xctest2 收款地址。") from None
            check(pq(script), "仅支持 xctest2 普通钱包地址。")
        if tid is not None:
            check(re.fullmatch('[0-9a-f]{64}', tid), "交易编号格式有误。")
        with self.lock, self.index.db:
            status = self.status()
            if address is None and tid is None:
                return status
            pool = self.index.sync(self.reader, self.client, status)
            if script is not None:
                result = dict(**status, address=address,
                              **self.index.account(script, status, self.reader))
            else:
                result = self.index.lookup(tid, status['height'])
            require(set(self.client.call('getrawmempool')) == pool)
            require(self.reader.rules()['tip'] == status['tip'])
            return checked_json(result)

    def _validate(self, tx, status):
        prev = []
        for i, item in enumerate(tx.inputs):
            check(not self.index.reserved(item.txid, item.vout), "输入已有付款记录，请先核对原交易。", 409)
            row = self.reader.call('gettxout', item.txid, item.vout, True)
            check(row is not None and row.get('tokenData') is None, "输入已被占用或不是原生币。", 409)
            output = verified_output(row, status['tip'])
            check(row['confirmations'] >= (MATURITY if row['coinbase'] else 1), "该笔资金尚不可用。", 409)
            pubkey = item.script[2427:]
            check(p2pqh(pubkey) == output.script and
                  verify(pubkey, tx.sighash(i, output), item.script[3:2424], 'xctest2'),
                  "付款签名与输入不符。")
            prev.append(output)
        try:
            fee = tx.fee(prev)
        except ValueError:
            raise Rejected("输入金额不足或超限。") from None
        size, rate = len(tx.serialize()), status['feePerKb']
        minimum = (size * rate + 999) // 1000
        # A single-output transfer may fold a sub-dust change amount into its fee.
        maximum = minimum if len(tx.outputs) == 2 else ((size + 46) * rate + 999) // 1000 + DUST - 1
        check(minimum <= fee <= maximum, "费率变化或手续费异常，请刷新后重新报价。", 409)
        check(self.client.preflight(tx).get("allowed") is True,
              "节点未接受该笔交易，请刷新后核对。", 409)

    def submit(self, raw, broadcast):
        tx = decode(raw)
        tid = tx.txid
        with self.lock:
            status = self.status()
            with self.index.db:
                pool = self.index.sync(self.reader, self.client, status)
                seen = self.index.lookup(tid, status["height"])['state']
                require(set(self.client.call('getrawmempool')) == pool)
                require(self.reader.rules()['tip'] == status['tip'])
            if seen in ('pending', 'confirmed'):
                return dict(txid=tid)
            check(not self.index.submitted(tid) and seen != 'detached',
                  "该笔交易曾提交或被撤块，请按原交易编号核对。", 409)
            self._validate(tx, status)
            require(self.status() == status)
            if broadcast:
                self.index.reserve(tx)
                try:
                    # preflight ran immediately above. Send exactly once, with
                    # reservations durable even if the response never arrives.
                    sent = self.client.call('sendrawtransaction', tx.serialize().hex())
                    require(sent == tid)
                except Exception:
                    raise Rejected("广播结果未知，请查原交易编号，勿重复付款。", 503) from None
            return dict(txid=tid)

