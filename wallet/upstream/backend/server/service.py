"""Pinned RC2 team reader plus a tightly scoped, already-signed payment path."""
import os
from pathlib import Path
import re
import threading

from xchain import Client, NetworkError, Transaction, address_script
from xchain.team import TeamReader, GENESIS, CHECKPOINT
from xchain.transaction import FINAL
from .spending import DUST, LIMIT, source
from .ledger import Index, MATURITY, MAX_SAFE, pq, sh32, tracked, require, units, verified_output

TEAM = '59460c0c92a4012954741cab6a98df49337c2deee5998724aae2323562da98f6'
UNAVAILABLE = "节点暂不可用、记录不一致或正在同步，请稍后刷新。"


class Rejected(Exception):
    def __init__(self, message, status=400, code=None):
        self.message, self.status, self.code = message, status, code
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
          and all(item.sequence == FINAL for item in tx.inputs)
          and pq(tx.outputs[0].script) and all(o.amount >= DUST for o in tx.outputs),
          "仅支持向普通地址转账，请检查输出金额和交易类型。")
    try:
        sources = [source(item) for item in tx.inputs]
    except ValueError:
        raise Rejected("仅支持普通钥匙与账户日常钥匙付款。") from None
    # At most one script of each kind. Never use ordinary transfer as a
    # general-purpose script payment or permit third-party change.
    own = {s.script for s in sources}
    check(len({sh32(script) for script in own}) == len(own)
          and tx.outputs[0].script not in own and
          (len(tx.outputs) == 1 or tx.outputs[1].script == sources[-1].script),
          "收款地址须与付款地址不同，找零须回原址。")
    return tx


class Wallet:
    def __init__(self, reader, client, index, *, isolated=False):
        self.reader, self.client, self.index = reader, client, index
        self.isolated = isolated
        self.index.bind_scope(isolated)
        self._protocol = None
        self.lock = threading.Lock()

    @classmethod
    def from_environment(cls):
        port = int(os.environ['WALLET_NODE_PORT'])
        cookie = Path(os.environ['WALLET_COOKIE'])
        db = os.getenv('WALLET_DB', ':memory:')
        require(cookie.is_absolute() and (db == ':memory:' or Path(db).is_absolute()))
        mode = os.getenv('WALLET_ISOLATED', '0')
        require(mode in ('0', '1'))
        if mode == '1':
            require(os.environ['WALLET_HOST'] in ('127.0.0.1:24961', '127.0.0.1:24971'))
            client = Client(port, cookie=cookie, genesis=GENESIS, timeout=5)
            return cls(client, client, Index(db), isolated=True)
        peer = int(os.environ['WALLET_PEER_PORT'])
        return cls(TeamReader(port, cookie=cookie, peer_port=peer, timeout=5),
                   Client(port, cookie=cookie, genesis=GENESIS, timeout=5), Index(db))

    def status(self):
        rules = self.reader.rules()
        if rules['genesis'] != GENESIS or rules['network'] != 'xctest2':
            raise NetworkError('unexpected genesis or network')
        if self.isolated:
            info = self.reader.call('getnetworkinfo')
            if (info['networkactive'] is not False or info['connections'] != 0
                    or self.reader.call('getbestblockhash') != rules['tip']):
                raise NetworkError('isolated node unavailable or branch changed')
            anchors = dict(lab=True, teamAnchor=None, checkpoint=None)
        else:
            if rules['next_height'] <= 2073 or self.reader.call('getblockhash', 2073) != TEAM:
                raise NetworkError('wrong team anchor')
            anchors = dict(teamAnchor=TEAM, checkpoint=CHECKPOINT)
        rate = max(1000, units(self.client.call('getmempoolinfo')['mempoolminfee']))
        require(rate <= 100_000)
        return checked_json(dict(network='xctest2', genesis=GENESIS, **anchors,
                                 height=rules['next_height'] - 1, tip=rules['tip'],
                                 feePerKb=rate, dust=DUST))

    def view(self, *, address=None, tid=None, account=None, daily=None):
        script = None
        if address is not None:
            try:
                script = address_script(address, 'xctest2')
            except ValueError:
                raise Rejected("无效的 xctest2 收款地址。") from None
            check(tracked(script), "仅支持 xctest2 普通地址和脚本账户地址。")
            check(not sh32(script) or self.index.supports_sh32,
                  '旧索引没有完整账户历史，请使用独立的新索引库。', 409)
        if account is not None:
            try:
                protocol = address_script(account, 'xctest2')
            except ValueError:
                raise Rejected("无效的协议账户地址。") from None
            check(script and pq(script) and sh32(protocol), "须同时提供普通收款地址和协议账户地址。")
            check(self.index.supports_sh32, "旧索引没有完整账户历史，请使用独立的新索引库。", 409)
            check(daily is None or re.fullmatch('[0-9a-f]{64}', daily), "日常钥匙摘要格式有误。")
        if tid is not None:
            check(re.fullmatch('[0-9a-f]{64}', tid), "交易编号格式有误。")
        with self.lock, self.index.db:
            status = self.status()
            if address is None and tid is None:
                return status
            pool = self.index.sync(self.reader, self.client, status)
            if account is not None:
                from .portfolio import combined
                result = dict(**status, address=address, account=account,
                              **combined(self.index, self.reader, status, script, protocol, daily))
            elif script is not None:
                result = dict(**status, address=address,
                              **self.index.account(script, status, self.reader))
            else:
                result = self.index.lookup(tid, status['height'])
            require(set(self.client.call('getrawmempool')) == pool)
            require(self.reader.rules()['tip'] == status['tip'])
            return checked_json(result)

    def protocol(self, payload, operation):
        from .protocol import Protocol
        with self.lock:
            if self._protocol is None:
                self._protocol = Protocol(self)
            return checked_json(self._protocol.handle(payload, operation))

    def _validate(self, tx, status):
        prev = []
        for i, item in enumerate(tx.inputs):
            check(not self.index.reserved(item.txid, item.vout), "输入已有付款记录，请先核对原交易。", 409)
            row = self.reader.call('gettxout', item.txid, item.vout, True)
            check(row is not None and row.get('tokenData') is None, "输入已被占用或不是原生币。", 409)
            output = verified_output(row, status['tip'])
            check(row['confirmations'] >= (MATURITY if row['coinbase'] else 1), "该笔资金尚不可用。", 409)
            check(source(item).verifies(tx, i, output),
                  "付款签名与输入不符。")
            prev.append(output)
        try:
            fee = tx.fee(prev)
        except ValueError:
            raise Rejected("输入金额不足或超限。") from None
        size, rate = len(tx.serialize()), status['feePerKb']
        minimum = (size * rate + 999) // 1000
        # A single-output transfer may fold a sub-dust change amount into its fee.
        maximum = minimum if len(tx.outputs) == 2 else ((size + (46 if pq(prev[-1].script) else 44)) * rate + 999) // 1000 + DUST - 1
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
            if self.isolated and os.environ.get('WALLET_R8_MANUAL') == '1':
                check(not pool, "已有待确认交易，请先完成上一笔本机确认。", 409)
            check(not self.index.submitted(tid) and seen != 'detached',
                  "该笔交易曾提交或被撤块，请按原交易编号核对。", 409)
            self._validate(tx, status)
            require(self.status() == status)
            if broadcast:
                self._send_once(tx)
            return dict(txid=tid)

    def _send_once(self, tx, *, lock_binding=None, replaces=None):
        # Both submission paths persist reservations before the single RPC.
        self.index.reserve(tx, lock_binding=lock_binding, replaces=replaces)
        try:
            sent = self.client.call('sendrawtransaction', tx.serialize().hex())
            require(sent == tx.txid)
            if lock_binding is not None:
                self.index.acknowledge_lock(sent)
        except Exception:
            raise Rejected("广播结果未知，请查原交易编号，勿重复付款。", 503, 'UNAVAILABLE') from None

