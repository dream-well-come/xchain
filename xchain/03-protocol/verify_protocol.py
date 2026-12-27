"""Exercise native protocol paths against a new local isolated node, never a live wallet."""
import argparse
from dataclasses import replace
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import time

import xchain
sys.path.insert(0, str(Path(__file__).resolve().parent))
from receipt import Receipt, require
from xchain import CScript, COIN, Key, Client, RPCError, Transaction, TxOutput, p2pqh, address, sha256
from xchain.protocol import ProtocolIndex, Account, Coin, Grant, Payment, Record, split, fund

FEE = 50_000


def keyset(delay=1440):
    keys = tuple(Key.generate() for _ in range(3))
    return Account.public(*(key.pubkey for key in keys), delay=delay), keys


def exercise(client, delay, *, long_recovery=False):
    network = client.network
    require(not long_recovery or (network == "xctest2" and delay == 720),
            "long recovery requires xctest2 and delay 720")
    test_boundaries = network == "xcpriv" or long_recovery
    evidence = dict(long_recovery=long_recovery)
    started = time.monotonic()
    args = {"network": network}
    rules = client.rules()
    rpc = client.call
    require(rpc("getblockcount") == 0 and rpc("getnetworkinfo")["connections"] == 0, "isolation")
    rejected, verified = [], []
    account, keys = keyset(delay)
    phone, computer, card = keys
    keys_original = phone
    next_account, next_keys = keyset(delay)
    accounts = [account, next_account]
    delegate, operator = Key.generate(), Key.generate()
    miner = address(phone.pubkey, network)

    def tip():
        return rpc("getblockcount")

    def mine(count):
        if not count:
            return
        limit = 726 + delay if test_boundaries else 160
        require(count > 0 and tip() + count <= limit, "excessive block count")
        while count:
            step = min(count, 32 if long_recovery and tip() >= 1200 else 128)
            made = rpc("generatetoaddress", step, miner)
            require(len(made) == step, "short block generation")
            if long_recovery and step > 1:
                print(tip(), "blocks", round(time.monotonic() - started, 2), "seconds", flush=True)
            count -= step

    def add(tx, label):
        check = client.preflight(tx)
        require(check["allowed"], (label, check))
        n = client.broadcast(tx)
        require(n == tx.txid, label)
        mine(1)
        now = tip()
        actual = rpc("getblock", rpc("getblockhash", now), 1)
        verified.append((now, receipt.confirm(actual, tx, label)))
        print(now, label, flush=True)
        return Coin.at(tx)

    def rejected_by_node(tx, label):
        check = rpc("testmempoolaccept", [tx.serialize().hex()])[0]
        require(check.get("allowed") is False and check.get("txid") == tx.txid, (label, check))
        rejected.append(dict(action=label, height=tip()+1, reason=check["reject-reason"]))

    mine(101)
    block = rpc("getblock", rpc("getblockhash", 1), 1)
    reward = Coin(block["tx"][0], 0, TxOutput(50*COIN, p2pqh(phone.pubkey)))
    receipt = Receipt(rpc, reward, FEE)
    payments = split([(next_account.lock, 600_000), (p2pqh(next_keys[0].pubkey), 250_000),
                      (p2pqh(computer.pubkey), 100_000), (p2pqh(card.pubkey), 50_000)])
    wallet = p2pqh(phone.pubkey)
    funding = [TxOutput(150_000, wallet), TxOutput(FEE, account.lock),
               TxOutput(2_000_000, account.lock), TxOutput(3_000_000, account.lock),
               TxOutput(1_100_000, account.lock), TxOutput(1_100_000, wallet),
               TxOutput(1_100_000, wallet)]
    funding += [TxOutput(FEE, wallet) for i in range(6)]
    funding += [TxOutput(reward.value - sum(o.amount for o in funding) - FEE, wallet)]
    source = fund(reward, phone, funding, FEE, **args)
    add(source, "funding")
    def src(i):
        return Coin.at(source, i)
    credential = add(account.register(src(0), phone, FEE, **args), "registration")
    did = credential.txid
    note = Record.data(b"local protocol exercise", credential.ref)
    credential = add(account.publish(credential, src(1), phone, note, FEE, **args), "data")
    cash = src(2)
    pending = add(account.transition(did, next_account, credential, cash, src(7), phone, FEE,
                  phase="start", start=tip()+1, signers=(computer, card), **args), "recovery-start")
    h = tip()
    pending_cash = Coin.at(verified[-1][1], 1)
    def finish(p, funds, start):
        return account.transition(did, next_account, p, funds, src(8), phone, FEE,
                                  phase="finish", start=start, **args)
    rejected_by_node(finish(pending, pending_cash, h), "finish-too-early")
    credential = add(account.transition(did, next_account, pending, pending_cash, src(9), phone,
                      FEE, phase="cancel", start=h, signers=(phone,), **args), "cancel")
    cash = Coin.at(verified[-1][1], 1)
    grant = Grant(account.keys[0], sha256(delegate.pubkey), account.lock, 1_000_000, 1, 12_000)
    current = add(grant.create(src(3), phone, FEE, account=account, **args), "grant")
    spend, state = grant.spend(current, delegate, next_account.lock, 400_000, FEE, tip()+1, tip()+7, **args)
    add(spend, "delegate-pay")
    current = Coin.at(spend, 1)
    require(state.spent == 450_000, "fee accounting")
    spend, state = state.spend(current, delegate, next_account.lock, 500_000, FEE, tip()+1, tip()+1, **args)
    add(spend, "delegate-limit")
    current = Coin.at(spend, 1)
    require(state.spent == 1_000_000 and not state.available(tip()+1), "limit")
    try:
        state.advance(current.value, account.lock, 1, FEE, tip()+1, tip()+2)
    except ValueError:
        pass
    else:
        raise RuntimeError("excess budget accepted")
    # A signed request at the exhausted grant must fail in the actual node too.
    over = Transaction((current.input(),), (TxOutput(current.value-FEE, next_account.lock),),
                       locktime=tip(), expiry=tip()+1)
    sig = delegate.sign(over.sighash(0, current.prevout, state.redeem), network)
    rejected_by_node(over.with_script(0, CScript([sig, delegate.pubkey, 0, state.redeem])), "spent-limit")
    secret = secrets.token_bytes(32)
    conditions = Payment(tip()+1, sha256(operator.pubkey), account.keys[0], account.lock,
                         sha256(secret), payments, FEE)
    funding = conditions.create(src(4), phone, FEE, account=account, **args)
    paid = add(funding, "lock-for-claim")
    require(conditions.accepts(funding, tip()), "payment acceptance")
    claim = conditions.claim(paid, operator, secret, **args)
    refund_secret = secrets.token_bytes(32)
    alternate = replace(conditions, block=tip()+1, secret_hash=sha256(refund_secret))
    unpaid = add(alternate.create(src(5), phone, FEE, **args), "lock-for-refund")
    last_secret = secrets.token_bytes(32)
    later = replace(conditions, block=tip()+1, secret_hash=sha256(last_secret))
    final = add(later.create(src(6), phone, FEE, **args), "lock-for-final-claim")
    mine(conditions.block+4-tip())
    rejected_by_node(claim, "H+5")
    mine(1)
    # Compare the fixed split to an otherwise fully balanced alternative.
    original = conditions.payments
    redistributed = (replace(original[0], amount=599_999), replace(original[1], amount=250_001))
    wrong = replace(claim, outputs=redistributed + claim.outputs[2:])
    sig = operator.sign(wrong.sighash(0, paid.prevout, conditions.redeem), network)
    rejected_by_node(wrong.with_script(0, CScript([sig, operator.pubkey, secret, 1, conditions.redeem])),
                     "fixed-split-mismatch")
    add(claim, "H+6-split")
    mine(alternate.deadline-1-tip())
    refund = alternate.refund(unpaid, phone, **args)
    rejected_by_node(refund, "refund-at-H+36")
    mine(1)
    rejected_by_node(alternate.claim(unpaid, operator, refund_secret, **args), "claim-at-H+37")
    require(later.deadline == tip()+1, "last eligible block")
    latest_claim = later.claim(final, operator, last_secret, **args)
    # Confirm the late claim and refund in the very same block.
    client.broadcast(latest_claim)
    add(refund, "H+37-refund")
    block = rpc("getblock", rpc("getblockhash", tip()), 1)
    verified.append((tip(), receipt.confirm(block, latest_claim, "H+36-split")))
    if test_boundaries:
        mine(719-tip())
        cross = Transaction((current.input(),), (TxOutput(current.value-FEE, next_account.lock),),
                            locktime=719, expiry=721)
        sig = delegate.sign(cross.sighash(0, current.prevout, state.redeem), network)
        rejected_by_node(cross.with_script(0, CScript([sig, delegate.pubkey, 0, state.redeem])),
                         "period-boundary")
        mine(1)
        balances = dict(available_at_720=state.available(720), available_before_721=state.available(721))
        rolled, state = state.spend(current, delegate, next_account.lock, 100_000, FEE, 721, 727, **args)
        require(state.day == 1 and state.spent == 150_000, "period reset")
        add(rolled, "period-reset")
        evidence["period_balances"] = dict(balances, available_after_721=state.available(721))
        current = Coin.at(rolled, 1)
    add(state.revoke(current, phone, FEE, **args), "revoke")
    if test_boundaries:
        h = tip()+1
        pending = add(account.transition(did, next_account, credential, cash, src(10), phone, FEE,
                      phase="start", start=h, signers=(computer, card), **args), "recovery-restart")
        pending_cash = Coin.at(verified[-1][1], 1)
        done = finish(pending, pending_cash, h)
        mine(delay-2)
        rejected_by_node(done, "finish-previous-block")
        mine(1)
        credential = add(done, "recovery-finish")
        cash = Coin.at(done, 1)
        headers = []
        for height in (719, 720, 721, h, h + delay - 1, h + delay):
            header = rpc("getblockheader", rpc("getblockhash", height))
            require(header["height"] == height and header["confirmations"] > 0, "detached boundary")
            headers.append({k: header[k] for k in ("height", "hash", "previousblockhash", "bits", "time", "chainwork")})
        evidence["boundary_headers"] = headers
        account, keys = next_account, next_keys
        phone, computer, card = keys
        next_account, next_keys = keyset(delay)
        accounts.append(next_account)
    for i, other in enumerate((1,2)):
        tx = account.transition(did, next_account, credential, cash, src(11+i), keys_original, FEE,
                                phase="rotate", signers=(phone, keys[other]), **args)
        credential = add(tx, "rotate-" + str(other))
        cash = Coin.at(tx, 1)
        account, keys = next_account, next_keys
        phone, computer, card = keys
        next_account, next_keys = keyset(delay)
        accounts.append(next_account)
    add(account.pay(cash, phone, split([(next_account.lock, cash.value-FEE)]), FEE, **args), "single-phone")
    ledger = receipt.finish()
    events = ledger["events"]
    index = ProtocolIndex(accounts=accounts, grants=(grant,), payments=(conditions, alternate, later))
    # Two independent settlements can enter the same block in either order.
    by_id = {tx.txid: tx for _, tx in verified}
    history = [(e["height"], by_id[e["txid"]]) for e in events]
    for h_tx, decoded in history:
        index.connect(h_tx, decoded)
    grant_id = events[5]["txid"]
    def check_index():
        require(not index.issues, index.issues)
        require(index.identities[did].account == account and not index.identities[did].pending, "identity")
        require(index.authorizations[grant_id].status == "revoked", "revocation")
        require(len(index.records) == 1 and next(iter(index.records.values())) == (did, note), "record")
        require(index.payments == {paid.txid: "claimed", unpaid.txid: "refunded", final.txid: "claimed"},
                "settlement")
    check_index()
    index.rewind(108)
    require(not index.payments and index.authorizations[grant_id].grant.spent == 450_000, "rewind")
    for h_tx, tx in history:
        if h_tx > 108:
            index.connect(h_tx, tx)
    check_index()
    return dict(network=network, rules=rules, genesis=rpc("getblockhash", 0),
                final_height=tip(), tip=rpc("getbestblockhash"), index_replayed=True,
                rewind_height=108, expected_rejections=rejected, delay=delay, **evidence, **ledger)


def sdk_manifest():
    root = Path(xchain.__file__).resolve().parent
    return {p.relative_to(root.parent).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted(root.rglob("*.py"))}


def main(scenario=exercise):
    parser = argparse.ArgumentParser()
    parser.add_argument("--node", required=True, type=Path)
    parser.add_argument("--run", required=True, type=Path)
    parser.add_argument("--network", choices=["xctest2", "xcpriv"], default="xctest2")
    parser.add_argument("--delay", choices=[720, 1440, 5040], type=int, default=1440)
    if scenario is exercise:
        parser.add_argument("--long-recovery", action="store_true",
                            help="run xctest2 through height 1446, requires --delay 720")
    args = parser.parse_args()
    long_recovery = getattr(args, "long_recovery", False)
    if long_recovery and (args.network != "xctest2" or args.delay != 720):
        parser.error("--long-recovery requires --network xctest2 --delay 720")
    os.umask(0o077)
    args.run.mkdir(parents=True, exist_ok=False)
    data = args.run.resolve() / "data"
    data.mkdir()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",0))
        port = sock.getsockname()[1]
    binary = args.node.resolve()
    digest = hashlib.sha256(binary.read_bytes()).hexdigest()
    cmd = [str(binary), "-"+args.network, "-datadir="+str(data), "-listen=0", "-discover=0", "-dnsseed=0",
           "-connect=0", "-listenonion=0", "-acceptnonstdtxn=0", "-txindex=1", "-dbcache=32", "-par=2",
           "-server=1", "-rpcbind=127.0.0.1", "-rpcport="+str(port), "-printtoconsole=0"]
    client = Client(port, network=args.network, cookie=data/args.network/".cookie", timeout=180)
    sdk = sdk_manifest()
    started_utc = datetime.now(timezone.utc).isoformat()
    started = time.monotonic()
    with (args.run/"process.log").open("xb") as log:
        p = subprocess.Popen(cmd, stdout=log, stderr=log)
        try:
            for _ in range(300):
                if p.poll() is not None:
                    raise RuntimeError("node exited, see process.log")
                try:
                    client.call("getblockcount")
                    break
                except (OSError, RPCError):
                    time.sleep(.1)
            else:
                raise RuntimeError("startup timed out")
            client.call("setnetworkactive", False)
            if long_recovery:
                report = scenario(client, args.delay, long_recovery=True)
            else:
                report = scenario(client, args.delay)
            require(client.call("getnetworkinfo")["connections"] == 0, "unexpected connections")
        finally:
            if p.poll() is None:
                try:
                    client.call("stop")
                except (OSError, RPCError):
                    p.terminate()
                p.wait(timeout=60)
    require(p.returncode == 0, "unclean node exit")
    require(sdk == sdk_manifest() and digest == hashlib.sha256(binary.read_bytes()).hexdigest(),
            "build changed during run")
    report.update(binary_sha256=digest, sdk_source_sha256=sdk, exit_code=p.returncode,
                  wall_clock=dict(started_utc=started_utc, finished_utc=datetime.now(timezone.utc).isoformat(),
                                  elapsed_ms=round((time.monotonic() - started) * 1000)))
    with (args.run/"result.json").open("x") as output:
        json.dump(report, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
