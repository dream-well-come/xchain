"""Read-only RC2 node commands. Never send transactions or export credentials."""
import argparse
import json
from pathlib import Path
import sqlite3
import sys

from .team import TeamReader
from .network import NetworkError
from .protocol.inspect import descriptors, inspect
from .protocol.local import LocalIndex, GENESIS, anchor
from .rpc import Client, RPCError


def _print(obj):
    print(json.dumps(obj, sort_keys=True, ensure_ascii=False), flush=True)


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("action", choices=("new", "sync", "follow", "query", "verify"))
    p.add_argument("--db", required=True)
    p.add_argument("--terms", type=Path)
    p.add_argument("--port", type=int)
    p.add_argument("--cookie")
    p.add_argument("--team", action="store_true", help="require the RC2 team checkpoint and loopback peer")
    p.add_argument("--tunnel-port", type=int)
    p.add_argument("--interval", type=int, default=5)
    p.add_argument("--kind", default="status", choices=("status", "identity", "balance",
                   "grant", "transaction", "payment", "record", "output"))
    p.add_argument("--ref")
    p.add_argument("--vout", type=int, default=0)
    a = p.parse_args(argv)
    if (a.tunnel_port is not None and not a.team) or (a.action == "query" and a.team):
        p.error("use --team only with node actions and --tunnel-port only with --team")
    reading = a.action in ("query", "verify")
    if a.interval < 1 or (reading and a.kind != "status" and not a.ref):
        p.error("expected positive interval and a reference for detail queries")
    if a.action != "query" and (not a.port or not a.cookie):
        p.error("provide local --port and --cookie")
    if a.action == "query" and (a.terms or a.port or a.cookie):
        p.error("query is local only; use verify to replay node data")
    terms = descriptors(json.loads(a.terms.read_text(encoding="utf8"))) if a.terms else {}
    client = None
    if a.action != "query":
        client = (TeamReader(a.port, cookie=a.cookie, timeout=90,
                             peer_port=24690 if a.tunnel_port is None else a.tunnel_port)
                  if a.team else Client(a.port, cookie=a.cookie, genesis=GENESIS, timeout=90))
        if a.action != "follow":
            anchor(client)
    with LocalIndex(a.db, create=a.action == "new", readonly=reading) as store:
        if reading:
            _print(inspect(store, a.kind, a.ref, a.vout, client=client,
                           verify=a.action == "verify", terms=terms))
            return
        if terms:
            store.register_descriptors(**terms)
        if a.action != "follow":
            _print(store.sync(client))
            return
        for result in store.follow(client, interval=a.interval):
            _print(result)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
    except (ValueError, TypeError, KeyError, RPCError, NetworkError, sqlite3.Error, OSError) as error:
        # Underlying messages might include a cookie path or private node data.
        _print({"status": "unverified", "error": type(error).__name__, "current": False})
        sys.exit(2)

