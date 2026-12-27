#!/usr/bin/env python3
# Copyright (c) 2026 The XCHAIN developers
# Distributed under the MIT software license, see the accompanying
# file COPYING or http://www.opensource.org/licenses/mit-license.php.
"""Minimal delivery loop ("improved lock-then-deliver") on regtest, on top of the expiry-height format.

Flow: seller privately hands the encrypted file and a key package to the buyer (off-chain, SIMULATED here with a
placeholder envelope); buyer locks the payment into a covenant output; once the lock has W confirmations the
seller reveals the per-order secret before deadline D and is paid, with the commission paid to a second output
in the same transaction (commission may be 0); after D the seller can no longer claim and the buyer refunds.

Placeholders (undecided rules, marked in the report): signatures are single ML-DSA-44 keys (daily-spend key
rule undecided); no identity credentials and no index checks; order/deal records are written but carry zero
identity fields; key-package envelope is a placeholder.
All keys and data are throw-away test values; the node only talks to itself.
"""

import hashlib
import json
import os
import time

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from test_framework.blocktools import create_block, create_coinbase
from test_framework.messages import COutPoint, CTransaction, CTxIn, CTxOut, ToHex, FromHex, hash256, TX_EXPIRY_VERSION
from test_framework.pqsig import PQKey, load_library, p2pqh_script
from test_framework.script import (
    OP_0, OP_0NOTEQUAL, OP_1, OP_2, OP_CHECKLOCKTIMEVERIFY, OP_CHECKPQSIGVERIFY, OP_CHECKSEQUENCEVERIFY,
    OP_DROP, OP_DUP, OP_ELSE, OP_ENDIF, OP_EQUAL, OP_EQUALVERIFY, OP_GREATERTHANOREQUAL, OP_HASH256, OP_IF,
    OP_INPUTINDEX, OP_LESSTHANOREQUAL, OP_NIP, OP_NUMEQUAL, OP_OUTPUTBYTECODE, OP_OUTPUTVALUE, OP_RETURN, OP_SHA256,
    OP_SIZE, OP_SPLIT, OP_SUB, OP_TXEXPIRYHEIGHT, OP_TXOUTPUTCOUNT, OP_UTXOVALUE, OP_VERIFY,
    CScript, sha256,
)
from test_framework.test_framework import BitcoinTestFramework
from test_framework.util import assert_equal, assert_raises_rpc_error

FEE = 20000
RESULTS = []


def sha(b):
    return hashlib.sha256(b).digest()


def push_payload(spk):
    """Return the single data push that follows OP_RETURN (handles direct push and OP_PUSHDATA1)."""
    if spk[1] <= 0x4b:
        return spk[2:2 + spk[1]]
    if spk[1] == 0x4c:
        return spk[3:3 + spk[2]]
    raise ValueError("unexpected push")


def record_header(rtype):
    # Protocol magic is undecided in the spec (placeholder 4 zero bytes); version 1; flags 0.
    return b"\x00\x00\x00\x00" + bytes([1, rtype, 0])


def opreturn(payload):
    return CScript([OP_RETURN, payload])


class MinimalLoopTest(BitcoinTestFramework):
    def set_test_params(self):
        self.num_nodes = 1
        self.setup_clean_chain = True
        self.extra_args = [["-acceptnonstdtxn=0"]]

    # ---- chain helpers ---------------------------------------------------------------------------------------
    def next_time(self):
        self.block_time += 1
        return self.block_time

    def make_block(self, parent_hash, height, txns=()):
        coinbase = create_coinbase(height, scriptPubKey=self.spk)
        coinbase.rehash()
        for t in txns:
            t.rehash()
        block = create_block(parent_hash, coinbase, self.next_time(), txns=list(txns))
        block.nVersion = 0x20000000
        block.solve()
        return block

    def mine(self, txns=()):
        node = self.nodes[0]
        block = self.make_block(node.getbestblockhash(), node.getblockcount() + 1, txns)
        assert_equal(node.submitblock(ToHex(block)), None)
        assert_equal(node.getbestblockhash(), block.hash)
        return block

    def mine_to(self, height):
        while self.nodes[0].getblockcount() < height:
            self.mine()

    def next_coin(self):
        cb = self.coinbases.pop(0)
        return cb.sha256, 0, cb.vout[0].nValue

    def assert_block_rejected(self, txns, reasons):
        node = self.nodes[0]
        tip = node.getbestblockhash()
        block = self.make_block(tip, node.getblockcount() + 1, txns)
        result = node.submitblock(ToHex(block))
        self.log.info("    submitblock -> %s", result)
        assert result is not None and any(r in result for r in reasons), result
        assert_equal(node.getbestblockhash(), tip)
        return result

    def record(self, case, ok, detail):
        RESULTS.append({"case": case, "ok": ok, "detail": detail})
        self.log.info("  RESULT %s: %s (%s)", case, "PASS" if ok else "FAIL", detail)
        assert ok, case

    # ---- covenant --------------------------------------------------------------------------------------------
    def covenant(self, p):
        """p: dict with seller/commission/refund scripts, amounts, secret hash, D, W, fee cap."""
        pay_n = 2 if p["comm_amt"] > 0 else 1
        s = [OP_IF,
             # (1) secret
             OP_SHA256, p["secret_hash"], OP_EQUALVERIFY,
             # (4) latest-inclusion height present and <= D
             OP_TXEXPIRYHEIGHT, OP_DUP, OP_0NOTEQUAL, OP_VERIFY, p["D"], OP_LESSTHANOREQUAL, OP_VERIFY,
             # (3) lock confirmed for W blocks (relative timelock; enforced with input sequence and version>=2)
             p["W"], OP_CHECKSEQUENCEVERIFY, OP_DROP,
             # (2) seller signature
             OP_DUP, OP_SHA256, sha256(p["seller_pk"]), OP_EQUALVERIFY, OP_CHECKPQSIGVERIFY,
             # outputs: exactly pay_n payment outputs, plus optionally one OP_RETURN record with value 0
             OP_TXOUTPUTCOUNT, OP_DUP, pay_n, OP_GREATERTHANOREQUAL, OP_VERIFY,
             OP_DUP, pay_n + 1, OP_LESSTHANOREQUAL, OP_VERIFY,
             OP_DUP, pay_n + 1, OP_NUMEQUAL, OP_IF,
             pay_n, OP_OUTPUTVALUE, OP_0, OP_EQUALVERIFY,
             pay_n, OP_OUTPUTBYTECODE, OP_SIZE, OP_NIP, OP_1, OP_GREATERTHANOREQUAL, OP_VERIFY,
             pay_n, OP_OUTPUTBYTECODE, OP_1, OP_SPLIT, OP_DROP, bytes([OP_RETURN]), OP_EQUALVERIFY,
             OP_ENDIF, OP_DROP,
             OP_0, OP_OUTPUTVALUE, p["seller_amt"], OP_GREATERTHANOREQUAL, OP_VERIFY,
             OP_0, OP_OUTPUTBYTECODE, p["seller_spk"], OP_EQUALVERIFY]
        if p["comm_amt"] > 0:
            s += [OP_1, OP_OUTPUTVALUE, p["comm_amt"], OP_GREATERTHANOREQUAL, OP_VERIFY,
                  OP_1, OP_OUTPUTBYTECODE, p["comm_spk"], OP_EQUALVERIFY]
        # fee taken out of the locked amount <= cap
        s += [OP_INPUTINDEX, OP_UTXOVALUE, OP_0, OP_OUTPUTVALUE, OP_SUB]
        if p["comm_amt"] > 0:
            s += [OP_1, OP_OUTPUTVALUE, OP_SUB]
        s += [p["fee_cap"], OP_LESSTHANOREQUAL,  # leaves exactly one item (true)
              OP_ELSE,
              p["D"], OP_CHECKLOCKTIMEVERIFY, OP_DROP,
              OP_DUP, OP_SHA256, sha256(p["buyer_pk"]), OP_EQUALVERIFY, OP_CHECKPQSIGVERIFY,
              OP_0, OP_OUTPUTBYTECODE, p["refund_spk"], OP_EQUALVERIFY,
              OP_1,
              OP_ENDIF]
        return CScript(s)

    # ---- off-chain, SIMULATED --------------------------------------------------------------------------------
    def offchain_prepare(self, order_id):
        """Seller: encrypt file, build placeholder key package bound to buyer receive secret + order secret."""
        plaintext = (b"sample dataset for order " + order_id + b"\n") * 400
        file_key = sha(b"file-key-" + order_id)
        nonce = sha(b"nonce-" + order_id)[:12]
        ciphertext = AESGCM(file_key).encrypt(nonce, plaintext, None)
        secret = sha(b"order-secret-" + order_id)
        # PLACEHOLDER envelope: wrap key = SHA256("pkg" || buyer receive secret || order secret).
        # Real envelope (post-quantum recipient key + order secret) is for the crypto expert to define.
        wrap_key = sha(b"pkg" + self.buyer_recv_secret + secret)
        package = AESGCM(wrap_key).encrypt(nonce, file_key, None)
        terms = {"order": order_id.decode(), "cipher_sha256": sha(ciphertext).hex(),
                 "package_sha256": sha(package).hex(), "secret_sha256": sha(secret).hex()}
        return {"plaintext": plaintext, "file_key": file_key, "nonce": nonce, "ciphertext": ciphertext,
                "secret": secret, "package": package, "terms": terms}

    def buyer_check_package(self, m):
        """Buyer checks fingerprints before locking (small proof and sampling preview not included)."""
        assert_equal(sha(m["ciphertext"]).hex(), m["terms"]["cipher_sha256"])
        assert_equal(sha(m["package"]).hex(), m["terms"]["package_sha256"])
        # outer layer: buyer opens with own receive secret; inner layer stays sealed without the order secret
        return True

    def open_package(self, m, recv_secret, secret):
        wrap_key = sha(b"pkg" + recv_secret + secret)
        return AESGCM(wrap_key).decrypt(m["nonce"], m["package"], None)

    # ---- transactions ------------------------------------------------------------------------------------------
    def lock(self, p, m, order_ref):
        node = self.nodes[0]
        redeem = self.covenant(p)
        spk = CScript([OP_HASH256, hash256(redeem), OP_EQUAL])
        locked = p["seller_amt"] + p["comm_amt"] + p["fee_cap"]
        txid, n, amount = self.next_coin()
        tx = CTransaction()
        tx.nVersion = 2
        tx.vin.append(CTxIn(COutPoint(txid, n), b""))
        tx.vout.append(CTxOut(locked, spk))
        rec = (record_header(0x06) + order_ref + bytes(32) + (0).to_bytes(2, "little") + bytes([1])
               + sha(json.dumps(m["terms"], sort_keys=True).encode()) + sha(self.buyer_recv_secret)
               + bytes(32))
        assert_equal(len(rec), 172)
        tx.vout.append(CTxOut(0, opreturn(rec)))
        tx.vout.append(CTxOut(amount - locked - FEE, self.spk))
        tx.vin[0].scriptSig = CScript([self.funder.sign_input(tx, 0, self.spk, amount), self.funder.pubkey])
        tx.rehash()
        node.sendrawtransaction(ToHex(tx))
        self.mine([tx])
        h = node.getblockcount()
        onchain = FromHex(CTransaction(), node.getrawtransaction(tx.hash))
        found = [push_payload(bytes(o.scriptPubKey)) for o in onchain.vout if bytes(o.scriptPubKey)[:1] == bytes([OP_RETURN])]
        self.record("lock tx carries the order record (172 bytes) on chain", found == [rec], f"{[len(x) for x in found]}")
        return {"coin": (tx.sha256, 0, locked), "redeem": redeem, "h": h, "tx": tx, "rec": rec}

    def claim(self, L, p, m, *, secret=None, expiry=None, version=TX_EXPIRY_VERSION, seq=None,
              seller_amt=None, comm_amt=None, seller_spk=None, comm_spk=None, extra_out=None,
              record=True, seller=None):
        txid, n, amount = L["coin"]
        seller = seller or self.seller
        tx = CTransaction()
        tx.nVersion = version
        tx.nExpiryHeight = p["D"] if expiry is None else expiry
        tx.vin.append(CTxIn(COutPoint(txid, n), b"", p["W"] if seq is None else seq))
        tx.vout.append(CTxOut(p["seller_amt"] if seller_amt is None else seller_amt,
                              seller_spk or p["seller_spk"]))
        if p["comm_amt"] > 0 or comm_amt is not None:
            tx.vout.append(CTxOut(p["comm_amt"] if comm_amt is None else comm_amt, comm_spk or p["comm_spk"]))
        if record:
            rec = record_header(0x07) + txid.to_bytes(32, "little") + n.to_bytes(2, "little") + bytes(32)
            assert_equal(len(rec), 73)
            tx.vout.append(CTxOut(0, opreturn(rec)))
        if extra_out is not None:
            tx.vout.append(extra_out)
        sig = seller.sign_input(tx, 0, L["redeem"], amount)
        tx.vin[0].scriptSig = CScript([sig, seller.pubkey, secret or m["secret"], OP_1, L["redeem"]])
        tx.rehash()
        return tx

    def refund(self, L, p, *, locktime=None, version=2, refund_spk=None):
        txid, n, amount = L["coin"]
        tx = CTransaction()
        tx.nVersion = version
        tx.nLockTime = p["D"] if locktime is None else locktime
        tx.vin.append(CTxIn(COutPoint(txid, n), b"", 0xfffffffe))
        tx.vout.append(CTxOut(amount - FEE, refund_spk or p["refund_spk"]))
        sig = self.buyer.sign_input(tx, 0, L["redeem"], amount)
        tx.vin[0].scriptSig = CScript([sig, self.buyer.pubkey, OP_0, L["redeem"]])
        tx.rehash()
        return tx

    # ---- test --------------------------------------------------------------------------------------------------
    def run_test(self):
        node = self.nodes[0]
        load_library(self.config["environment"]["BUILDDIR"])
        self.funder = PQKey(bytes([11] * 32))
        self.seller = PQKey(bytes([12] * 32))
        self.buyer = PQKey(bytes([13] * 32))
        self.commission = PQKey(bytes([14] * 32))
        self.other = PQKey(bytes([15] * 32))
        self.buyer_recv_secret = sha(b"buyer-receive-secret-placeholder")
        self.spk = p2pqh_script(self.funder.pubkey)
        self.block_time = node.getblockheader(node.getbestblockhash())["time"]
        self.coinbases = [self.mine().vtx[0] for _ in range(200)]
        addr = node.decodescript(self.spk.hex())["addresses"][0]
        node.generatetoaddress(1400 - node.getblockcount(), addr)
        self.block_time = node.getblockheader(node.getbestblockhash())["time"]
        self.coinbases = self.coinbases[100:]

        self.metrics = []
        self.happy("A-main", W=6, margin=36, comm=50000)
        self.happy("B-commission0", W=6, margin=36, comm=0)
        self.negatives()
        self.refund_paths()
        self.late_claim_purged()
        self.reorg_case()
        for name, W, margin in [("P-W2-M36", 2, 36), ("P-W6-M12", 6, 12), ("P-W12-M48", 12, 48),
                                ("P-W1-M8", 1, 8)]:
            self.happy(name, W=W, margin=margin, comm=50000)
        self.param_boundaries()

        out = os.environ.get("LOOP_RESULTS", "/tmp/minimal_loop_results.json")
        with open(out, "w") as f:
            json.dump({"results": RESULTS, "metrics": self.metrics}, f, indent=1, ensure_ascii=False)

    def params(self, W, margin, comm, h_lock_next):
        D = h_lock_next + margin
        return {"W": W, "D": D, "seller_amt": 1000000, "comm_amt": comm, "fee_cap": 40000,
                "seller_pk": self.seller.pubkey, "buyer_pk": self.buyer.pubkey,
                "seller_spk": p2pqh_script(self.seller.pubkey),
                "comm_spk": p2pqh_script(self.commission.pubkey),
                "refund_spk": p2pqh_script(self.buyer.pubkey)}

    def setup_order(self, name, W, margin, comm):
        node = self.nodes[0]
        m = self.offchain_prepare(name.encode())
        p = self.params(W, margin, comm, node.getblockcount() + 1)
        p["secret_hash"] = sha(m["secret"])
        # step 1: seller hands over (simulated) and buyer checks
        self.buyer_check_package(m)
        # step 2: buyer locks
        L = self.lock(p, m, hash256(name.encode()) + (0).to_bytes(2, "little"))
        assert_equal(p["D"] - L["h"], margin)
        return p, m, L

    def happy(self, name, W, margin, comm):
        node = self.nodes[0]
        self.log.info("[%s] happy path W=%d margin=%d commission=%d", name, W, margin, comm)
        p, m, L = self.setup_order(name, W, margin, comm)
        h = L["h"]
        # step 3: before W confirmations the claim cannot enter the mempool
        early_rejected_at = []
        while node.getblockcount() < h + W - 1:
            tx = self.claim(L, p, m)
            try:
                node.sendrawtransaction(ToHex(tx))
                early_ok = True
            except Exception as e:
                early_ok = False
                early_rejected_at.append((node.getblockcount(), str(e)[:90]))
            self.record(f"{name}: claim before W confirmations refused (tip {node.getblockcount()})",
                        not early_ok, early_rejected_at[-1][1] if early_rejected_at else "ACCEPTED")
            self.mine()
        assert_equal(node.getblockcount(), h + W - 1)
        tx = self.claim(L, p, m)
        t0 = time.time()
        node.sendrawtransaction(ToHex(tx))
        t_accept = time.time() - t0
        self.mine([tx])
        mined = node.getblockcount()
        assert_equal(mined, h + W)
        info = node.getrawtransaction(tx.hash, True)
        outs = info["vout"]
        assert_equal(int(outs[0]["value"] * 100000000), p["seller_amt"])
        if comm > 0:
            assert_equal(int(outs[1]["value"] * 100000000), comm)
            assert_equal(outs[1]["scriptPubKey"]["hex"], p["comm_spk"].hex())
        self.record(f"{name}: claim at exactly W confirmations, seller and commission paid", True,
                    f"lock height {h}, claim mined in block {mined}, seller {p['seller_amt']}, commission {comm}")
        recs = [bytes(o.scriptPubKey) for o in tx.vout if bytes(o.scriptPubKey)[:1] == bytes([OP_RETURN])]
        raw_claim = FromHex(CTransaction(), node.getrawtransaction(tx.hash))
        recs = [bytes(o.scriptPubKey) for o in raw_claim.vout if bytes(o.scriptPubKey)[:1] == bytes([OP_RETURN])]
        ok_rec = len(recs) == 1 and len(recs[0]) == 2 + 73 and recs[0][2:9] == record_header(0x07) \
            and recs[0][9:41] == L["coin"][0].to_bytes(32, "little")
        self.record(f"{name}: claim tx carries the deal record (73 bytes) pointing at the lock output", ok_rec, "ok")
        # step: buyer reads the secret from chain, opens the package, decrypts
        raw = FromHex(CTransaction(), node.getrawtransaction(tx.hash))
        pushes = list(CScript(raw.vin[0].scriptSig))
        revealed = [x for x in pushes if isinstance(x, bytes) and len(x) == 32 and sha(x) == p["secret_hash"]]
        assert_equal(len(revealed), 1)
        fk = self.open_package(m, self.buyer_recv_secret, revealed[0])
        pt = AESGCM(fk).decrypt(m["nonce"], m["ciphertext"], None)
        assert_equal(pt, m["plaintext"])
        self.record(f"{name}: buyer reads secret from chain, opens package, plaintext matches", True, "ok")
        # case 6: someone with the secret but without the buyer receive secret
        try:
            self.open_package(m, sha(b"someone-else"), revealed[0])
            opened = True
        except Exception:
            opened = False
        self.record(f"{name}: third party with secret but no buyer receive secret cannot open", not opened, "ok")
        try:
            self.open_package(m, self.buyer_recv_secret, sha(b"wrong"))
            opened2 = True
        except Exception:
            opened2 = False
        self.record(f"{name}: buyer without the order secret cannot open", not opened2, "ok")
        lock_size = len(L["tx"].serialize())
        claim_size = len(tx.serialize())
        fee_paid = L["coin"][2] - sum(o.nValue for o in tx.vout)
        self.metrics.append({"run": name, "W": W, "margin": margin, "commission": comm,
                             "lock_tx_bytes": lock_size, "claim_tx_bytes": claim_size,
                             "covenant_bytes": len(L["redeem"]), "lock_height": h, "claim_block": mined,
                             "deadline": p["D"], "fee_paid_by_claim": fee_paid,
                             "claim_accept_seconds": round(t_accept, 4),
                             "order_record_bytes": len(L["rec"])})

    def expect_reject(self, case, tx, fragment=None):
        node = self.nodes[0]
        try:
            node.sendrawtransaction(ToHex(tx))
            self.record(case, False, "ACCEPTED")
        except Exception as e:
            msg = str(e)
            self.record(case, fragment is None or fragment in msg, msg[:160])

    def negatives(self):
        node = self.nodes[0]
        self.log.info("[N] negative cases on the claim path")
        p, m, L = self.setup_order("N", 6, 36, 50000)
        self.mine_to(L["h"] + 6 - 1)
        self.expect_reject("N: wrong secret", self.claim(L, p, m, secret=sha(b"bad")), "EQUALVERIFY")
        self.expect_reject("N: no latest height (expiry 0)", self.claim(L, p, m, expiry=0), "VERIFY")
        self.expect_reject("N: latest height after deadline", self.claim(L, p, m, expiry=p["D"] + 1), "VERIFY")
        self.expect_reject("N: old version 2 (no latest-height field)", self.claim(L, p, m, version=2), "VERIFY")
        self.expect_reject("N: underpay seller", self.claim(L, p, m, seller_amt=p["seller_amt"] - 1))
        self.expect_reject("N: underpay commission", self.claim(L, p, m, comm_amt=p["comm_amt"] - 1))
        self.expect_reject("N: seller paid to wrong address",
                           self.claim(L, p, m, seller_spk=p2pqh_script(self.other.pubkey)))
        self.expect_reject("N: commission paid to wrong address",
                           self.claim(L, p, m, comm_spk=p2pqh_script(self.other.pubkey)))
        self.expect_reject("N: extra output added",
                           self.claim(L, p, m, extra_out=CTxOut(10000, p2pqh_script(self.other.pubkey))))
        # fee above cap: pay seller less of the surplus... fee = locked - outputs; lower outputs raise fee.
        # paying exactly the due amounts gives fee = fee_cap - 0 = fee_cap (boundary ok). Add nothing; instead
        # shrink nothing. To exceed the cap the spender would need an extra output (already rejected) -- so test
        # the boundary: fee == cap accepted later. Here: record output with non-zero value drains value -> fee up
        # not possible without changing outputs. Use a non-zero-value OP_RETURN record:
        tx = self.claim(L, p, m, record=False)
        tx.vout.append(CTxOut(1, opreturn(record_header(0x07))))
        sig = self.seller.sign_input(tx, 0, L["redeem"], L["coin"][2])
        tx.vin[0].scriptSig = CScript([sig, self.seller.pubkey, m["secret"], OP_1, L["redeem"]])
        tx.rehash()
        self.expect_reject("N: record output carrying value", tx)
        self.expect_reject("N: signed by someone other than seller", self.claim(L, p, m, seller=self.other))
        self.expect_reject("N: sequence disables relative lock", self.claim(L, p, m, seq=0xfffffffe))
        self.expect_reject("N: sequence smaller than W but lock mature", self.claim(L, p, m, seq=5))
        # valid claim with latest height == D and fee == cap
        tx = self.claim(L, p, m, expiry=p["D"])
        node.sendrawtransaction(ToHex(tx))
        self.mine([tx])
        self.record("N: valid claim (latest height = D, fee = cap) accepted", True, "ok")
        self.neg_lock = (L, p, m)

    def refund_paths(self):
        node = self.nodes[0]
        self.log.info("[R] refund path")
        p, m, L = self.setup_order("R", 6, 36, 50000)
        D = p["D"]
        self.mine_to(D - 1)  # next block is D
        self.expect_reject("R: refund in block D (deadline block) refused", self.refund(L, p), "non-final")
        self.assert_block_rejected([self.refund(L, p)], ["nonfinal"])
        self.expect_reject("R: refund with earlier locktime", self.refund(L, p, locktime=D - 1))
        self.mine()  # tip D, next D+1
        self.expect_reject("R: after deadline, seller claim refused", self.claim(L, p, m), "bad-txns-expired")
        self.assert_block_rejected([self.claim(L, p, m)], ["bad-txns-expired"])
        late = self.claim(L, p, m, expiry=p["D"] + 5)
        self.expect_reject("R: after deadline, claim declaring later latest height refused", late)
        self.expect_reject("R: after deadline, refund to another address refused",
                           self.refund(L, p, refund_spk=p2pqh_script(self.other.pubkey)), "EQUALVERIFY")
        r = self.refund(L, p)
        node.sendrawtransaction(ToHex(r))
        self.mine([r])
        assert_equal(node.getblockcount(), D + 1)
        info = node.getrawtransaction(r.hash, True)
        assert_equal(info["vout"][0]["scriptPubKey"]["hex"], p["refund_spk"].hex())
        self.record("R: refund mined in block D+1, paid to buyer refund address", True,
                    f"refund tx {len(r.serialize())} bytes")
        self.metrics.append({"run": "R-refund", "refund_tx_bytes": len(r.serialize())})

    def late_claim_purged(self):
        node = self.nodes[0]
        self.log.info("[L] claim broadcast before deadline but not mined, deadline passes")
        p, m, L = self.setup_order("L", 6, 36, 50000)
        D = p["D"]
        self.mine_to(D - 1)
        tx = self.claim(L, p, m)
        node.sendrawtransaction(ToHex(tx))
        assert tx.hash in node.getrawmempool()
        self.mine()  # block D without the claim; next block is D+1, so expiry D can no longer be included
        mp = node.getrawmempool()
        self.record("L: unmined claim removed from mempool once it can no longer be included", tx.hash not in mp,
                    f"tip {node.getblockcount()}, mempool {mp}")
        # the secret: it was sent to the node, so it left the seller's hands even though never mined
        r = self.refund(L, p)
        node.sendrawtransaction(ToHex(r))
        self.mine([r])
        self.record("L: buyer refunds afterwards", True, "ok")

    def reorg_case(self):
        node = self.nodes[0]
        self.log.info("[G] reorg removes a mined claim and the deadline passes on the new chain")
        p, m, L = self.setup_order("G", 6, 36, 50000)
        D = p["D"]
        self.mine_to(D - 1)
        fork = node.getbestblockhash()
        claim = self.claim(L, p, m)
        node.sendrawtransaction(ToHex(claim))
        a_d = self.mine([claim])
        assert_equal(node.getblockcount(), D)
        b_d = self.make_block(fork, D)
        node.submitblock(ToHex(b_d))
        b_d1 = self.make_block(b_d.hash, D + 1)
        node.submitblock(ToHex(b_d1))
        assert_equal(node.getbestblockhash(), b_d1.hash)
        assert claim.hash not in node.getrawmempool()
        self.assert_block_rejected([claim], ["bad-txns-expired"])
        try:
            node.sendrawtransaction(ToHex(claim))
            again = True
        except Exception:
            again = False
        self.record("G: after reorg past deadline, old claim cannot be re-mined", not again, f"chain A block {a_d.hash[:12]}")
        r = self.refund(L, p)
        node.sendrawtransaction(ToHex(r))
        self.mine([r])
        self.record("G: buyer refunds on the new chain", True, "ok")

    def param_boundaries(self):
        node = self.nodes[0]
        self.log.info("[PB] parameter groups: claim window edges")
        for W, margin in [(6, 36), (2, 36), (6, 12), (12, 48), (1, 8)]:
            name = f"PB-W{W}-M{margin}"
            # latest possible claim: broadcast at tip D-1
            p, m, L = self.setup_order(name + "a", W, margin, 50000)
            D = p["D"]
            self.mine_to(D - 1)
            tx = self.claim(L, p, m)
            node.sendrawtransaction(ToHex(tx))
            self.mine([tx])
            self.record(f"{name}: claim mined in block D (latest possible)", node.getblockcount() == D,
                        f"window from block {L['h'] + W} to {D} = {D - (L['h'] + W) + 1} blocks")
            self.metrics.append({"run": name, "window_blocks": D - (L["h"] + W) + 1,
                                 "first_claim_block_offset": W, "deadline_offset": margin})
            # earliest refund
            p, m, L = self.setup_order(name + "b", W, margin, 50000)
            D = p["D"]
            self.mine_to(D)
            r = self.refund(L, p)
            node.sendrawtransaction(ToHex(r))
            self.mine([r])
            self.record(f"{name}: refund mined in block D+1 (earliest possible)", node.getblockcount() == D + 1, "ok")


if __name__ == "__main__":
    MinimalLoopTest().main()
