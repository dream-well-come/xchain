"""Independent native grant exercise: concurrent drafts, exact fee limit, undo and replay."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from verify_protocol import main
from receipt import Receipt, require
from xchain import Key, COIN, CScript, TxOutput, Transaction, address, p2pqh, p2sh32, sha256
from xchain.protocol import Grant, ProtocolIndex, Coin, fund


def exercise(client, delay):
    rpc = client.call
    network = client.network
    args = dict(network=network)
    rules = client.rules()
    require(rpc("getblockcount") == 0 and rpc("getnetworkinfo")["connections"] == 0, "isolation")
    phone, delegate, receiver = (Key.generate() for i in range(3))
    owner, payee = p2pqh(phone.pubkey), p2pqh(receiver.pubkey)
    miner = address(phone.pubkey, network)
    fee = 50_000
    grant = Grant(sha256(phone.pubkey), sha256(delegate.pubkey), owner,
                  1_000_000, 102, 120, recipient=payee)
    index = ProtocolIndex(grants=[grant])
    snapshots, rejected = [], []

    def submit(tx, action):
        client.broadcast(tx)
        tip = rpc("generatetoaddress", 1, miner)[0]
        block = rpc("getblock", tip, 1)
        index.connect(block["height"], receipt.confirm(block, tx, action))

    def reject(tx, tag):
        check = rpc("testmempoolaccept", [tx.serialize().hex()])[0]
        require(check["txid"] == tx.txid and not check["allowed"], tag)
        rejected.append(dict(label=tag,reason=check["reject-reason"]))

    created = rpc("generatetoaddress", 101, miner)
    reward = Coin(rpc("getblock", created[0], 1)["tx"][0], 0, TxOutput(50*COIN, owner))
    receipt = Receipt(rpc, reward, fee)
    prepared = fund(reward, phone, (TxOutput(2_000_000+fee,owner),
                                    TxOutput(reward.value-2_000_000-2*fee,owner)), fee, **args)
    submit(prepared, "funding")
    opening = grant.create(Coin.at(prepared), phone, fee, **args)
    submit(opening, "grant")
    at_open = receipt.live.copy()
    coin = Coin.at(opening)
    ref = opening.txid

    def state():
        require(not index.issues, index.issues)
        return index.authorizations[ref]

    def snapshot(stage, expected):
        current = state()
        height = rpc("getblockcount")
        rows = receipt.snapshot(expected)
        locked = expected[(current.coin.txid, current.coin.vout)] if current.coin else None
        snapshots.append(dict(stage=stage, height=height, tip=rpc("getbestblockhash"),
                              status=current.status, grant_output=locked, utxos=rows,
                              spent=current.grant.spent, available=current.grant.available(height)))

    a, successor = grant.spend(coin, delegate, payee, 600_000, fee, 104, 110, **args)
    b, _ = grant.spend(coin, delegate, payee, 500_000, fee, 104, 110, **args)
    require(client.preflight(a)["allowed"] and client.preflight(b)["allowed"], "separate drafts")
    client.broadcast(a)
    reject(b,"other draft after mempool acceptance")
    tip = rpc("generatetoaddress",1,miner)[0]
    block = rpc("getblock", tip, 1)
    index.connect(block["height"], receipt.confirm(block, a, "delegate-pay"))
    reject(b,"other draft after confirmation")
    require(state().grant == successor and state().grant.available(104) == 350_000, "first debit")
    snapshot("before_undo", receipt.live)
    # Actual chain rollback using only this process's new data directory.
    rpc("invalidateblock", tip)
    index.rewind(103)
    require(rpc("getblockcount") == 103 and state().coin == coin and
            state().grant.available(103) == 1_000_000 and rpc("gettxout",ref,0,False), "rollback")
    snapshot("after_undo", at_open)
    rpc("reconsiderblock", tip)
    require(rpc("getbestblockhash") == tip, "reconsider")
    replay = Transaction.parse(bytes.fromhex(rpc("getrawtransaction", a.txid, False, tip)))
    require(replay == a, "reconsidered transaction mismatch")
    index.connect(104, replay)
    require(state().grant == successor, "replay")
    snapshot("after_reconsider", receipt.live)
    change = Coin.at(a,1)
    # Same delegation, same fee, one base unit above remaining allowance.
    remaining = change.value - 350_001
    # Keep the rest of the template unchanged. Encode the exact cumulative debit.
    excessive = successor.redeem[:5] + (1_000_001).to_bytes(8, 'little') + successor.redeem[13:]
    over = Transaction((change.input(),), (TxOutput(300_001,payee), TxOutput(remaining,p2sh32(excessive))),
                       locktime=104,expiry=105)
    sig = delegate.sign(over.sighash(0,change.prevout,successor.redeem),network)
    reject(over.with_script(0,CScript([sig,delegate.pubkey,0,successor.redeem])), "one over including fee")
    exact, successor = successor.spend(change, delegate, payee, 300_000, fee, 105, 105, **args)
    submit(exact, "delegate-limit")
    snapshot("after_limit", receipt.live)
    require(state().grant.available(105) == 0, "exact limit")
    returned = successor.revoke(Coin.at(exact,1),phone,fee,**args)
    submit(returned, "revoke")
    snapshot("after_revoke", receipt.live)
    require(state().status == "revoked" and not state().coin and not rpc("getrawmempool"), "revoke")
    ledger = receipt.finish()
    return dict(network=network, rules=rules, genesis=rpc("getblockhash", 0),
                tip=rpc("getbestblockhash"), rejected=rejected, revoked=True, grant_snapshots=snapshots,
                undo_from=104, undo_to=103, reconsidered=True, final_height=rpc("getblockcount"),
                credited=reward.value, authorized_debit=successor.spent,
                payee_received=a.outputs[0].amount + exact.outputs[0].amount,
                recovered=returned.outputs[0].amount, **ledger)


if __name__ == "__main__":
    main(exercise)
