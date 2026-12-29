"""Web3AI xctest2 wallet API. Keep the vendor tree unchanged.

Launch with the wallet Python environment and the same variables as upstream
backend/run.py. The extension keeps the encrypted signed transaction locally.
This service stores only the original txid and its reserved input references.
"""
import os
from pathlib import Path
import re
import resource
import sys

import uvicorn

BACKEND = Path(__file__).resolve().parent / "upstream/backend"
sys.path.insert(0, str(BACKEND))
from server.app import create_app as upstream_app, error
from server.ledger import Index, require
from server.service import Wallet as BaseWallet, Rejected, check, decode


class _OwnReservations:
    """The original transaction can reuse only its complete reservation set."""

    def __init__(self, index, tx):
        # The SDK hashes the canonical signed serialization, including every
        # signature, amount, fee, recipient and change output, to get the txid.
        rows = index.q("SELECT prev,n FROM reservations WHERE tx=?", (tx.txid,))
        self.owned = {tuple(row) for row in rows}
        check(self.owned == {(item.txid, item.vout) for item in tx.inputs},
              "原交易的预留记录不完整，请先核对账本。", 409)
        # Let upstream recheck the real index scope, including on exact retry.
        self.bind_scope = index.bind_scope

    def reserved(self, prev, n):
        # Never write to the database. All competing signatures continue to
        # see the existing reservations, including while this RPC is in flight.
        return (prev, n) not in self.owned


class Wallet(BaseWallet):
    """Use upstream transaction validation, including on an exact retry."""

    def _state(self, tid, status):
        with self.index.db:
            pool = self.index.sync(self.reader, self.client, status)
            state = self.index.lookup(tid, status["height"])["state"]
            require(set(self.client.call("getrawmempool")) == pool)
            require(self.reader.rules()["tip"] == status["tip"])
            return state

    def submit(self, raw, broadcast):
        tx = decode(raw)
        tid = tx.txid
        with self.lock:
            status = self.status()
            seen = self._state(tid, status)
            if seen in ("pending", "confirmed"):
                return {"txid": tid}
            check(seen == "unknown", "该笔交易曾被撤块，请先核对原交易。", 409)
            retry = self.index.submitted(tid)
            validator = self
            if retry:
                # Restrict the exception to the upstream validator's one
                # reservation check. Recheck every UTXO, maturity, signature,
                # fee, and the node's acceptance policy even on exact retries.
                validator = BaseWallet(self.reader, self.client, _OwnReservations(self.index, tx),
                                       isolated=self.isolated)
            validator._validate(tx, status)
            require(self.status() == status)
            if not broadcast:
                return {"txid": tid}
            if not retry:
                self.index.reserve(tx)
            try:
                sent = self.client.call("sendrawtransaction", tx.serialize().hex())
                require(sent == tid)
            except Exception:
                # A lost acknowledgement is not evidence of rejection.
                # Re-read once, without resending or releasing any inputs.
                try:
                    if self._state(tid, self.status()) in ("pending", "confirmed"):
                        return {"txid": tid}
                except Exception:
                    pass
                raise Rejected("广播结果未知，请按原交易编号核对。仅可补交原签名，勿重复付款。", 503) from None
            return {"txid": tid}


def create_app(wallet, hostname, *, lab=False):
    app = upstream_app(wallet, hostname, lab=lab)
    if lab:
        # In local mode this extension is the only approved browser origin.
        # The upstream host, path, method, loopback and rate checks still run.
        @app.middleware("http")
        async def local_origin(request, call_next):
            origins = request.headers.getlist("origin")
            if origins and origins != ["chrome-extension://ihpkbjialaeinjjmineoaipgfkjbgall"]:
                return error("请求来源不允许。", 403)
            return await call_next(request)
    return app


def main():
    # Keep the upstream loopback binding and gateway restrictions. Never run
    # the test fixture's chain-status override in the integrated service.
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    host = os.environ["WALLET_HOST"]
    lab = host == "127.0.0.1:24961"
    if not lab and not re.fullmatch(r"[a-z0-9][a-z0-9.-]*[.][a-z]{2,}", host):
        raise SystemExit("Expected the local host or an HTTPS gateway hostname")
    for name in ("WALLET_DB", "WALLET_COOKIE", "XCHAIN_OPENSSL_LIB"):
        path = Path(os.environ[name])
        if not path.is_absolute() or (name != "WALLET_DB" and not path.is_file()):
            raise SystemExit("Check " + name)
    app = create_app(Wallet.from_environment(), hostname=host, lab=lab)
    uvicorn.run(app, host="127.0.0.1", port=24961, http="h11", loop="asyncio",
                ws="none", proxy_headers=False, server_header=False, access_log=False,
                log_level="critical", limit_concurrency=20, timeout_keep_alive=5,
                timeout_graceful_shutdown=15)


if __name__ == "__main__":
    main()
