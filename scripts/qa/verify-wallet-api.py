"""Exercise the integrated wallet API on a fresh RC2 node with P2P disabled.

Run with -IB. --pipe is exclusively for verify-wallet-payment.cjs. Live team
checks do not pass on this chain. Only the private test server uses LabWallet.
"""
import json
import os
from pathlib import Path
import runpy
import socket
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from threading import Thread
import time
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
import httpx
import uvicorn

BACKEND = ROOT / "wallet/upstream/backend"
os.environ.setdefault("XCHAIN_OPENSSL_LIB", str(ROOT / ".runtime/lib/libcrypto.3.dylib"))
sys.path[:0] = [str(ROOT / "scripts/qa"), str(ROOT / "wallet")]
from test_wallet_payment import Fixture, VALUE, check, node, temporary_root
from xchain.team import GENESIS, TeamReader, TeamWaiting
from xchain import Key, Transaction, TxInput, TxOutput, address, address_script
from backend import Wallet, Index, create_app
from server.ledger import units
from server.service import DUST


class LabWallet(Wallet):
    """Only override chain status for this private disconnected test node."""

    def status(self):
        net = self.reader.call("getnetworkinfo")
        check(net["connections"] == 0 and net["networkactive"] is False)
        rules = self.reader.rules()
        check(rules["network"] == "xctest2" and rules["genesis"] == GENESIS)
        fee = max(1000, units(self.reader.call("getmempoolinfo")["mempoolminfee"]))
        check(fee <= 100_000)
        # Do not advertise the public team's historical anchors on this chain.
        return dict(network="xctest2", genesis=GENESIS, checkpoint=None, teamAnchor=None,
                    height=rules["next_height"] - 1, tip=rules["tip"], feePerKb=fee, dust=DUST)


@contextmanager
def serve(wallet):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        host = "127.0.0.1:" + str(sock.getsockname()[1])
        app = create_app(wallet, host, lab=True)
        config = uvicorn.Config(app, host="127.0.0.1", port=0, http="h11", loop="asyncio",
                                ws="none", proxy_headers=False, access_log=False, log_level="critical")
        server = uvicorn.Server(config)
        thread = Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            for _ in range(300):
                if server.started:
                    break
                check(thread.is_alive())
                time.sleep(.02)
            check(server.started)
            with httpx.Client(base_url="http://" + host + "/v1/", trust_env=False, timeout=30) as session:
                def request(path, raw=None, expected=200):
                    r = session.get(path) if raw is None else session.post(path, json={"raw": raw})
                    if r.status_code != expected:
                        print("FAIL HTTP", path.partition("/")[0], "expected", expected, "got", r.status_code, file=sys.stderr)
                    check(r.status_code == expected and r.headers["cache-control"] == "no-store")
                    return r.json()
                yield request
        finally:
            server.should_exit = True
            thread.join(10)
            check(not thread.is_alive())


class DropFirstSend:
    """Only the first broadcast RPC is lost. Never installed in the service."""

    def __init__(self, client):
        self.client = client
        self.preflight = client.preflight
        self.attempts = 0

    def call(self, method, *args):
        if method == "sendrawtransaction":
            self.attempts += 1
            if self.attempts == 1:
                raise TimeoutError
        return self.client.call(method, *args)


class ApiFixture(Fixture):
    drop = None

    def request(self, data):
        if data["op"] == "lookup":
            check(self.drop and self.signed and data["txid"] == self.signed.txid)
            return self.http("tx/" + data["txid"])
        return super().request(data)

    def read(self, who):
        check(who in (self.sender, self.recipient))
        return self.http("wallet/" + who)

    def submit(self, op, raw):
        check(op in ("preflight", "broadcast") and self.source and not self.sent)
        tx = Transaction.parse(bytes.fromhex(raw))
        check(tx.serialize().hex() == raw and len(tx.inputs) == 1)
        check((tx.inputs[0].txid, tx.inputs[0].vout) == (self.source, 0))
        fee = len(tx.serialize())
        check(fee == 3885 and tx.outputs == (TxOutput(VALUE, self.scripts[1]),
              TxOutput(self.value - VALUE - fee, self.scripts[0])))
        if self.drop and self.signed:
            check(tx == self.signed and raw == self.signed.serialize().hex())
            if op == "broadcast" and not self.drop.attempts:
                detail = self.http(op, raw, 503)["detail"]
                check("广播结果未知" in detail and not self.rpc.call("getrawmempool"))
                return dict(txid=tx.txid, detail=detail)
            check(self.drop.attempts == 1)
        else:
            check((op == "preflight" and not self.signed) or (op == "broadcast" and tx == self.signed))
        result = self.http(op, raw)
        check(result == {"txid": tx.txid})
        if op == "preflight":
            check(not self.rpc.call("getrawmempool"))
            self.signed = tx
        else:
            check(self.rpc.call("getrawmempool") == [tx.txid])
            check(not self.drop or self.drop.attempts == 2)
            self.sent = tx
        return result


def exercise(f, wallet, db):
    rpc, http = f.rpc.call, f.http
    key = Key.generate()
    info = f.setup(address(key.pubkey), address(Key.generate().pubkey))
    h = http("status")
    check(h["height"] == 207 and h["tip"] == rpc("getbestblockhash"))
    check(h["checkpoint"] is None and h["teamAnchor"] is None)
    # A new index can read a script account. Ordinary transfers still require
    # a regular recipient, checked separately during preflight below.
    account = http("wallet/" + info["market"])
    check(account["address"] == info["market"] and account["tip"] == h["tip"])
    check(account["available"] == sum(o["amount"] for o in account["utxos"]))
    check(all(o["script"] == address_script(info["market"]).hex() for o in account["utxos"]))
    check(http("wallet/" + info["market"][:-1], expected=400)["detail"])
    check(f.read(f.recipient)["available"] == 0)
    prev = f.rpc.get_output(f.source, 0)
    amount, fee = info["value"], info["fee"]
    change = amount - VALUE - fee
    check(prev == TxOutput(amount, f.scripts[0]))

    def sign(to, amount_out=VALUE, fee_out=fee):
        outputs = [TxOutput(amount_out, address_script(to)),
                   TxOutput(amount - amount_out - fee_out, f.scripts[0])]
        return Transaction([TxInput(f.source, 0)], outputs).sign(0, prev, key)

    tx = sign(f.recipient)
    raw = tx.serialize().hex()
    lookup = "tx/" + tx.txid
    check(http(lookup)["state"] == "unknown")
    rpc("invalidateblock", h["tip"])
    cold = f.read(f.sender)
    check(cold["immature"] == amount and cold["available"] == 0 and not cold["utxos"])
    http("preflight", raw, 409)
    rpc("reconsiderblock", h["tip"])
    mature = f.read(f.sender)
    check(mature["immature"] == 0 and mature["available"] == amount and len(mature["utxos"]) == 1)
    print("PASS HTTP 状态和 SQLite 索引同步，99 次确认不可花费，100 次确认余额转为可用")
    http("preflight", sign(info["market"]).serialize().hex(), 400)
    http("preflight", sign(f.recipient, fee_out=fee+1).serialize().hex(), 409)
    check(not rpc("getrawmempool") and not wallet.index.submitted(tx.txid))
    print("PASS 允许查询 P2SH32 账户，拒绝错误地址、向脚本账户普通转账及多收 0.00000001 测试币手续费，未写链")
    f.submit("preflight", raw)
    check(not wallet.index.reserved(f.source, 0) and not wallet.index.submitted(tx.txid))
    sent = f.submit("broadcast", raw)
    check(wallet.index.reserved(f.source, 0) and wallet.index.submitted(tx.txid))
    check(http(lookup)["state"] == "pending")
    check(http("broadcast", raw) == sent and rpc("getrawmempool") == [tx.txid])
    http("broadcast", sign(f.recipient, VALUE+1).serialize().hex(), 409)
    check(f.read(f.sender)["pending"] == change and f.read(f.recipient)["pending"] == VALUE)
    print("PASS 真签名、预检无预留、广播持久化、重复提交幂等、冲突输入拒绝、两端待确认金额一致")
    result = f.confirm()
    check(result["height"] == 208 and result["amount"] == VALUE and result["change"] == change)
    check(http(lookup) == dict(txid=tx.txid, state="confirmed", height=208, confirmations=1))
    for who, value, delta in [(f.sender, change, -VALUE-fee), (f.recipient, VALUE, VALUE)]:
        s = f.read(who)
        check((s["available"], s["pending"], s["immature"]) == (value, 0, 0))
        entry = s["history"][0]
        check(entry["delta"] == delta and entry["fee"] == fee and entry["to"] == f.recipient)
        check(entry["txid"] == tx.txid and entry["state"] == "confirmed")
    check(http("broadcast", raw) == sent and not rpc("getrawmempool"))
    print("PASS 高度 208，收款 1000000 聪，手续费 3885 聪，找零 4998996115 聪，交易和余额一致")
    tip = rpc("getbestblockhash")
    rpc("invalidateblock", tip)
    check(http(lookup)["state"] == "pending" and f.read(f.recipient)["pending"] == VALUE)
    rpc("reconsiderblock", tip)
    check(http(lookup)["state"] == "confirmed" and not rpc("getrawmempool"))
    persisted = Index(db)
    try:
        check(persisted.submitted(tx.txid) and persisted.reserved(f.source, 0))
        check(persisted.block(208) == tip and persisted.lookup(tx.txid, 208)["state"] == "confirmed")
    finally:
        persisted.db.close()
    check(rpc("verifychain", 4, 0) is True)
    print("PASS 撤块后回交易池，恢复区块后重新确认，重读索引与完整链校验通过")

    # Model a transport timeout before the second transaction reaches this
    # isolated node. Only the final send is dropped. HTTP, fee checks, node
    # preflight, the durable reservation and the reopened index all stay real.
    next_tx = Transaction([TxInput(tx.txid, 1)], [tx.outputs[0],
                          TxOutput(change - VALUE - fee, f.scripts[0])]).sign(0, tx.outputs[1], key)
    lost = next_tx.serialize().hex()
    unavailable = DropFirstSend(f.rpc)
    with serve(LabWallet(f.rpc, unavailable, wallet.index)) as req:
        check("广播结果未知" in req("broadcast", lost, 503)["detail"])
        check(unavailable.attempts == 1 and not rpc("getrawmempool"))
    class LoseAcknowledgment:
        attempts = 0
        preflight = f.rpc.preflight

        def call(self, method, *args):
            if method == "sendrawtransaction":
                self.attempts += 1
                check(args == (lost,) and rpc(method, *args) == next_tx.txid)
                raise TimeoutError
            return rpc(method, *args)

    changed = Transaction([TxInput(tx.txid, 1)], [TxOutput(VALUE + 1, f.scripts[1]),
                          TxOutput(change - VALUE - fee - 1, f.scripts[0])]).sign(0, tx.outputs[1], key)
    reopened = Index(db)
    accepted = LoseAcknowledgment()
    try:
        retry = LabWallet(f.rpc, accepted, reopened)
        with serve(retry) as req:
            check(req("tx/" + next_tx.txid)["state"] == "unknown")
            s = req("wallet/" + f.sender)
            check(reopened.reserved(tx.txid, 1) and f.rpc.get_output(tx.txid, 1) == tx.outputs[1])
            check(not rpc("getrawmempool") and not s["utxos"] and s["available"] == s["pending"] == 0)
            req("broadcast", changed.serialize().hex(), 409)
            check(not reopened.submitted(changed.txid))
            print("PASS 节点收到交易前超时，503。重开数据库后仍预留原输入，金额改变 1 聪的新签名返回 409")
            # Simulate an incomplete recovery record; the original input
            # must not be granted an exception for any unrelated reservation.
            with reopened.db:
                reopened.q("UPDATE reservations SET tx=? WHERE prev=? AND n=1", (changed.txid, tx.txid))
            req("broadcast", lost, 409)
            with reopened.db:
                reopened.q("UPDATE reservations SET tx=? WHERE prev=? AND n=1", (next_tx.txid, tx.txid))
            check(not rpc("getrawmempool") and not accepted.attempts)
            print("PASS 预留记录不匹配时拒绝提交，未广播")
            # The same genesis and txid never authorize crossing index scopes.
            with patch.object(retry, "isolated", not retry.isolated):
                req("broadcast", lost, 503)
            check(reopened.reserved(tx.txid, 1) and not rpc("getrawmempool") and not accepted.attempts)
            print("PASS 原签名补交时网络与预留索引范围不一致，拒绝广播并保留原输入")
            expected = {"txid": next_tx.txid}
            check(req("preflight", lost) == expected and not accepted.attempts)
            check(reopened.reserved(tx.txid, 1) and not rpc("getrawmempool"))
            # Exact replay is user-initiated. Race two identical submissions
            # while dropping the one acknowledgement from the real node.
            with ThreadPoolExecutor(max_workers=2) as workers:
                replies = list(workers.map(lambda _: req("broadcast", lost), range(2)))
            check(replies == [expected, expected] and accepted.attempts == 1)
            check(rpc("getrawmempool") == [next_tx.txid])
            check(req("tx/" + next_tx.txid)["state"] == "pending")
            check(req("wallet/" + f.sender)["pending"] == change - VALUE - fee)
            check(req("wallet/" + f.recipient)["pending"] == VALUE)
            print("PASS 原签名重新预检未写链，并发补交两次仅广播一次。受理后丢失回执，核查交易池确认已受理")
            f.box.mine()
            check(req("tx/" + next_tx.txid) == dict(**expected, state="confirmed", height=209, confirmations=1))
            check(req("broadcast", lost) == expected and accepted.attempts == 1)
            check(not rpc("getrawmempool") and rpc("verifychain", 4, 0) is True)
            check(f.rpc.get_output(tx.txid, 1) is None)
            for who, balance in ((f.sender, change - VALUE - fee), (f.recipient, 2 * VALUE)):
                snapshot = req("wallet/" + who)
                check(snapshot["available"] == balance and snapshot["pending"] == 0)
                check(sum(x["amount"] for x in snapshot["utxos"]) == balance)
                check(snapshot["history"][0]["txid"] == next_tx.txid)
            print("PASS 高度 209，补交入块后双方可用余额分别为", change - VALUE - fee, "和", 2 * VALUE,
                  "测试聪。重试已确认交易未再广播，完整链校验通过")
    finally:
        reopened.db.close()


def main(pipe, retry=False):
    if not pipe:
        print("SDK", TeamReader.__module__, "使用已安装的官方团队 SDK，未连接团队节点")
        runpy.run_path(str(BACKEND / "tests/test_api.py"), run_name="__main__")
    with temporary_root() as tmp, node(ROOT / ".runtime/node/src/bitcoind", tmp) as client:
        db = tmp / "wallet.db"
        f = ApiFixture(client, tmp)
        index = Index(db)
        try:
            if not pipe:
                reader = TeamReader(client.port, cookie=client.cookie, peer_port=24690 if client.port != 24690 else 24691)
                try:
                    reader.rules()
                except TeamWaiting:
                    pass
                else:
                    raise AssertionError("Disconnected node was accepted")
                with serve(Wallet(reader, client, index)) as req:
                    req("status", expected=503)
                print("PASS 官方 TeamReader 在真实禁用 P2P 节点返回 TeamWaiting，原服务状态 503。以下仅用隔离测试状态")
            if retry:
                f.drop = DropFirstSend(client)
            wallet = LabWallet(client, f.drop or client, index)
            with serve(wallet) as f.http:
                if pipe:
                    for line in sys.stdin:
                        print(json.dumps(f.request(json.loads(line))), flush=True)
                else:
                    exercise(f, wallet, db)
            f.offline()
        finally:
            index.db.close()
            f.box.chain.close()
    check(not tmp.exists())
    if not pipe:
        print("PASS 关闭一次性回环服务，清理临时节点、账户和 SQLite 数据库")


if __name__ == "__main__":
    retry = sys.argv[1:] == ["--pipe-retry"]
    pipe = retry or sys.argv[1:] == ["--pipe"]
    if not __debug__ or (sys.argv[1:] and not pipe):
        raise SystemExit("Use python -IB verify-wallet-api.py [--pipe|--pipe-retry]")
    try:
        main(pipe, retry)
    except Exception as exc:
        tb = exc.__traceback__
        line = 0
        while tb:
            if tb.tb_frame.f_code.co_filename == __file__:
                line = tb.tb_lineno
            tb = tb.tb_next
        # Exclude all request data, identifiers, signed bytes, paths and keys.
        print(json.dumps({"failure": line, "kind": type(exc).__name__}), flush=True)
        sys.exit(1)
