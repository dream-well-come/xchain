#!/usr/bin/env python3
# Copyright (c) 2026 The XCHAIN developers
# Distributed under the MIT software license, see the accompanying
# file COPYING or http://www.opensource.org/licenses/mit-license.php.
"""Latest-inclusion height (nExpiryHeight, transactions of version 0x58430001) on regtest.

A locked payment with deadline D can be claimed by the seller only in blocks <= D (the claim tx declares
nExpiryHeight <= D, checked by OP_TXEXPIRYHEIGHT in the script, enforced by consensus), and refunded by the
buyer only in blocks >= D+1 (OP_CHECKLOCKTIMEVERIFY with nLockTime = D).

Covers: claim before / at the deadline, claim after the deadline (mempool and block), refund before / after the
deadline, unaffected plain transactions, boundary heights, mempool purge of expired txs and their children,
re-org behaviour, and the rules being off with -expiryheight=-1.
All keys and data are throw-away test values; the node only talks to itself.
"""

from test_framework.blocktools import create_block, create_coinbase
from test_framework.messages import COutPoint, CTransaction, CTxIn, CTxOut, ToHex, FromHex, hash256, TX_EXPIRY_VERSION
from test_framework.pqsig import PQKey, load_library, p2pqh_script
from test_framework.script import (
    OP_0, OP_0NOTEQUAL, OP_1, OP_CHECKLOCKTIMEVERIFY, OP_CHECKPQSIG, OP_DROP, OP_DUP, OP_ELSE, OP_ENDIF,
    OP_EQUAL, OP_EQUALVERIFY, OP_HASH256, OP_IF, OP_LESSTHANOREQUAL, OP_SHA256, OP_TXEXPIRYHEIGHT, OP_VERIFY,
    CScript, sha256,
)
from test_framework.test_framework import BitcoinTestFramework
from test_framework.util import assert_equal, assert_raises_rpc_error

FEE = 20000


class TxExpiryTest(BitcoinTestFramework):
    def set_test_params(self):
        self.num_nodes = 1
        self.setup_clean_chain = True
        # Standard relay policy, so the expiry-version standardness change is exercised too.
        self.extra_args = [["-acceptnonstdtxn=0"]]

    # ---- helpers -------------------------------------------------------------------------------------------
    def next_time(self):
        self.block_time += 1
        return self.block_time

    def make_block(self, parent_hash, height, txns=()):
        coinbase = create_coinbase(height, scriptPubKey=self.spk)
        coinbase.rehash()
        for t in txns:
            t.rehash()
        block = create_block(parent_hash, coinbase, self.next_time(), txns=list(txns))
        block.nVersion = 0x20000000  # BIP34/65/66 header version rules apply past their regtest heights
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
        """A mature P2PQH coinbase output (txid int, n, amount)."""
        cb = self.coinbases.pop(0)
        return cb.sha256, 0, cb.vout[0].nValue

    def p2pqh_spend(self, coin, version=2, expiry=0, spk=None):
        txid, n, amount = coin
        tx = CTransaction()
        tx.nVersion = version
        tx.nExpiryHeight = expiry
        tx.vin.append(CTxIn(COutPoint(txid, n), b""))
        tx.vout.append(CTxOut(amount - FEE, spk or self.spk))
        tx.vin[0].scriptSig = CScript([self.key.sign_input(tx, 0, self.spk, amount), self.key.pubkey])
        tx.rehash()
        return tx

    def contract(self, deadline):
        """Locked payment: seller claims with the secret before/at deadline, buyer refunds after it."""
        return CScript([
            OP_IF,
            OP_SHA256, sha256(self.secret), OP_EQUALVERIFY,
            OP_TXEXPIRYHEIGHT, OP_DUP, OP_0NOTEQUAL, OP_VERIFY, deadline, OP_LESSTHANOREQUAL, OP_VERIFY,
            OP_DUP, OP_SHA256, sha256(self.seller.pubkey), OP_EQUALVERIFY, OP_CHECKPQSIG,
            OP_ELSE,
            deadline, OP_CHECKLOCKTIMEVERIFY, OP_DROP,
            OP_DUP, OP_SHA256, sha256(self.buyer.pubkey), OP_EQUALVERIFY, OP_CHECKPQSIG,
            OP_ENDIF,
        ])

    def lock(self, deadline):
        """Fund a locked payment with the given deadline and mine it. Returns (coin, redeem script)."""
        redeem = self.contract(deadline)
        spk = CScript([OP_HASH256, hash256(redeem), OP_EQUAL])
        tx = self.p2pqh_spend(self.next_coin(), spk=spk)
        self.nodes[0].sendrawtransaction(ToHex(tx))
        self.mine([tx])
        return (tx.sha256, 0, tx.vout[0].nValue), redeem

    def claim(self, coin, redeem, *, version=TX_EXPIRY_VERSION, expiry=0, secret=None):
        txid, n, amount = coin
        tx = CTransaction()
        tx.nVersion = version
        tx.nExpiryHeight = expiry
        tx.vin.append(CTxIn(COutPoint(txid, n), b"", 0xfffffffe))
        tx.vout.append(CTxOut(amount - FEE, p2pqh_script(self.seller.pubkey)))
        sig = self.seller.sign_input(tx, 0, redeem, amount)
        tx.vin[0].scriptSig = CScript([sig, self.seller.pubkey, secret or self.secret, OP_1, redeem])
        tx.rehash()
        return tx

    def refund(self, coin, redeem, locktime, *, version=2, expiry=0):
        txid, n, amount = coin
        tx = CTransaction()
        tx.nVersion = version
        tx.nExpiryHeight = expiry
        tx.nLockTime = locktime
        tx.vin.append(CTxIn(COutPoint(txid, n), b"", 0xfffffffe))
        tx.vout.append(CTxOut(amount - FEE, p2pqh_script(self.buyer.pubkey)))
        sig = self.buyer.sign_input(tx, 0, redeem, amount)
        tx.vin[0].scriptSig = CScript([sig, self.buyer.pubkey, OP_0, redeem])
        tx.rehash()
        return tx

    def assert_block_rejected(self, txns, reason):
        node = self.nodes[0]
        tip = node.getbestblockhash()
        block = self.make_block(tip, node.getblockcount() + 1, txns)
        result = node.submitblock(ToHex(block))
        self.log.info("    submitblock -> %s", result)
        assert result is not None and reason in result, result
        assert_equal(node.getbestblockhash(), tip)

    # ---- test ------------------------------------------------------------------------------------------------
    def run_test(self):
        node = self.nodes[0]
        load_library(self.config["environment"]["BUILDDIR"])
        self.key = PQKey(bytes([11] * 32))
        self.seller = PQKey(bytes([12] * 32))
        self.buyer = PQKey(bytes([13] * 32))
        self.secret = bytes([0x5a] * 32)
        self.spk = p2pqh_script(self.key.pubkey)
        self.block_time = node.getblockheader(node.getbestblockhash())["time"]

        self.log.info("Mine 130 blocks paying to P2PQH")
        self.coinbases = [self.mine().vtx[0] for _ in range(130)]
        self.coinbases = self.coinbases[:30]  # only the mature ones are used
        # Regtest turns on OP_CHECKLOCKTIMEVERIFY as a consensus rule only at height 1351 (BIP65Height; the XCHAIN
        # networks use 1). Below that a block may contain a refund with too early an nLockTime, so move past it.
        self.log.info("Mine past regtest's BIP65 height (1351) so the refund path's CLTV is a consensus rule")
        addr = node.decodescript(self.spk.hex())["addresses"][0]
        node.generatetoaddress(1400 - node.getblockcount(), addr)
        self.block_time = node.getblockheader(node.getbestblockhash())["time"]

        self.test_plain_transactions()
        self.test_claim_before_and_at_deadline()
        self.test_claim_after_deadline()
        self.test_refund()
        self.test_mempool_purge()
        self.test_reorg()
        self.test_rules_off()

    def test_plain_transactions(self):
        node = self.nodes[0]
        self.log.info("[5] Plain transactions without a deadline are unaffected")
        for version in (1, 2):
            tx = self.p2pqh_spend(self.next_coin(), version=version)
            assert "expiryheight" not in node.decoderawtransaction(ToHex(tx))
            node.sendrawtransaction(ToHex(tx))
            self.mine([tx])
            assert_equal(node.getrawtransaction(tx.hash, True)["confirmations"], 1)
        self.log.info("    expiry version with expiry 0 (no limit) stays valid across blocks and is mined later")
        tx = self.p2pqh_spend(self.next_coin(), version=TX_EXPIRY_VERSION, expiry=0)
        assert_equal(node.decoderawtransaction(ToHex(tx))["expiryheight"], 0)
        node.sendrawtransaction(ToHex(tx))
        self.mine()
        self.mine()
        assert tx.hash in node.getrawmempool()
        self.mine([tx])
        assert tx.hash not in node.getrawmempool()
        self.log.info("    a plain expiry-version tx with a far deadline is relayed, decoded and mined")
        h = node.getblockcount()
        tx = self.p2pqh_spend(self.next_coin(), version=TX_EXPIRY_VERSION, expiry=h + 100)
        assert_equal(node.decoderawtransaction(ToHex(tx))["expiryheight"], h + 100)
        node.sendrawtransaction(ToHex(tx))
        self.mine([tx])
        assert_equal(node.getrawtransaction(tx.hash, True)["expiryheight"], h + 100)
        self.log.info("    changing the deadline after signing breaks the signature (it is signed over)")
        tx = self.p2pqh_spend(self.next_coin(), version=TX_EXPIRY_VERSION, expiry=h + 100)
        tx.nExpiryHeight = h + 101
        tx.rehash()
        assert_raises_rpc_error(-26, "Signature must be zero", node.sendrawtransaction, ToHex(tx))
        self.log.info("    versions 3, 4 and the neighbours of the expiry version are still rejected")
        for v in (3, 4, TX_EXPIRY_VERSION - 1, TX_EXPIRY_VERSION + 1):
            tx = self.p2pqh_spend(self.next_coin(), version=v)
            assert_raises_rpc_error(-26, "version", node.sendrawtransaction, ToHex(tx))

    def test_claim_before_and_at_deadline(self):
        node = self.nodes[0]
        self.log.info("[1] Claim before the deadline succeeds")
        D = node.getblockcount() + 6
        coin, redeem = self.lock(D)
        self.log.info("    (the claim path never accepts a wrong secret)")
        assert_raises_rpc_error(-26, "EQUALVERIFY", node.sendrawtransaction,
                                ToHex(self.claim(coin, redeem, expiry=D, secret=bytes(32))))
        tx = self.claim(coin, redeem, expiry=D)
        node.sendrawtransaction(ToHex(tx))
        self.mine([tx])
        assert node.getblockcount() < D
        assert_equal(node.getrawtransaction(tx.hash, True)["confirmations"], 1)

        self.log.info("[6] Boundary: a claim included exactly in block D is valid (mempool at tip D-1, then mined)")
        D = node.getblockcount() + 5
        coin, redeem = self.lock(D)
        self.mine_to(D - 1)
        tx = self.claim(coin, redeem, expiry=D)
        node.sendrawtransaction(ToHex(tx))
        block = self.mine([tx])
        assert_equal(node.getblockcount(), D)
        assert_equal(node.getblock(block.hash)["tx"][1], tx.hash)

        self.log.info("[6] Boundary: the node's own block template includes an expiry=D tx in block D")
        D = node.getblockcount() + 5
        coin, redeem = self.lock(D)
        self.mine_to(D - 1)
        tx = self.claim(coin, redeem, expiry=D)
        node.sendrawtransaction(ToHex(tx))
        addr = node.decodescript(self.spk.hex())["addresses"][0]
        bh = node.generatetoaddress(1, addr)[0]
        assert_equal(node.getblockcount(), D)
        assert tx.hash in node.getblock(bh)["tx"]

    def test_claim_after_deadline(self):
        node = self.nodes[0]
        self.log.info("[2] Claim after the deadline is rejected")
        D = node.getblockcount() + 5
        coin, redeem = self.lock(D)
        self.mine_to(D)  # next block is D+1
        tx = self.claim(coin, redeem, expiry=D)
        self.log.info("    mempool rejects expiry=D at tip D (next block D+1)")
        assert_raises_rpc_error(-26, "bad-txns-expired", node.sendrawtransaction, ToHex(tx))
        self.log.info("    a block at height D+1 containing it is rejected")
        self.assert_block_rejected([tx], "bad-txns-expired")
        self.log.info("    the seller cannot dodge the rule with a later deadline: script fails")
        late = self.claim(coin, redeem, expiry=D + 1)
        assert_raises_rpc_error(-26, "OP_VERIFY", node.sendrawtransaction, ToHex(late))
        self.assert_block_rejected([late], "blk-bad-inputs")
        self.log.info("    nor with no deadline at all (expiry version with expiry 0, or version 2): script fails")
        assert_raises_rpc_error(-26, "OP_VERIFY", node.sendrawtransaction,
                                ToHex(self.claim(coin, redeem, expiry=0)))
        assert_raises_rpc_error(-26, "OP_VERIFY", node.sendrawtransaction,
                                ToHex(self.claim(coin, redeem, version=2)))
        self.late_coin = (coin, redeem, D)

    def test_refund(self):
        node = self.nodes[0]
        self.log.info("[3] Refund before the deadline is rejected")
        D = node.getblockcount() + 5
        coin, redeem = self.lock(D)
        self.mine_to(D - 1)  # next block is D: claim is still allowed, refund must not be
        tx = self.refund(coin, redeem, D)
        assert_raises_rpc_error(-26, "non-final", node.sendrawtransaction, ToHex(tx))
        self.assert_block_rejected([tx], "bad-txns-nonfinal")
        self.log.info("    an earlier nLockTime does not help: CHECKLOCKTIMEVERIFY fails")
        early = self.refund(coin, redeem, D - 1)
        assert_raises_rpc_error(-26, "Locktime requirement not satisfied", node.sendrawtransaction, ToHex(early))
        self.assert_block_rejected([early], "blk-bad-inputs")

        self.log.info("[4] Refund after the deadline succeeds (first possible block is D+1)")
        self.mine()  # tip D, next block D+1
        node.sendrawtransaction(ToHex(tx))
        self.mine([tx])
        assert_equal(node.getblockcount(), D + 1)
        assert_equal(node.getrawtransaction(tx.hash, True)["confirmations"], 1)

        self.log.info("[2]/[4] The coin whose claim was refused in test 2 is refunded by the buyer")
        coin, redeem, D = self.late_coin
        tx = self.refund(coin, redeem, D)
        node.sendrawtransaction(ToHex(tx))
        self.mine([tx])

    def test_mempool_purge(self):
        node = self.nodes[0]
        self.log.info("[6] Mempool: expiry=D accepted at tip D-1, purged (with its child) when block D omits it")
        h = node.getblockcount()
        D = h + 2
        self.mine_to(D - 1)
        parent = self.p2pqh_spend(self.next_coin(), version=TX_EXPIRY_VERSION, expiry=D)
        node.sendrawtransaction(ToHex(parent))
        child = self.p2pqh_spend((parent.sha256, 0, parent.vout[0].nValue), version=2)
        node.sendrawtransaction(ToHex(child))
        keep = self.p2pqh_spend(self.next_coin(), version=TX_EXPIRY_VERSION, expiry=D + 1)
        node.sendrawtransaction(ToHex(keep))
        assert_equal(set(node.getrawmempool()), {parent.hash, child.hash, keep.hash})
        self.mine()  # block D without them
        assert_equal(node.getblockcount(), D)
        assert_equal(node.getrawmempool(), [keep.hash])
        assert_raises_rpc_error(-26, "bad-txns-expired", node.sendrawtransaction, ToHex(parent))
        self.mine()  # block D+1 without it
        assert_equal(node.getrawmempool(), [])

    def test_reorg(self):
        node = self.nodes[0]
        self.log.info("[6] Re-org: a claim mined in block D on chain A cannot be re-mined on a longer chain B")
        D = node.getblockcount() + 5
        coin, redeem = self.lock(D)
        other = self.p2pqh_spend(self.next_coin(), version=TX_EXPIRY_VERSION, expiry=D + 50)
        node.sendrawtransaction(ToHex(other))
        self.mine_to(D - 1)
        fork = node.getbestblockhash()
        claim = self.claim(coin, redeem, expiry=D)
        node.sendrawtransaction(ToHex(claim))
        a_d = self.mine([claim, other])
        assert_equal(node.getblockcount(), D)
        assert_equal(node.getrawtransaction(claim.hash, True)["confirmations"], 1)

        self.log.info("    chain B: empty blocks D and D+1 from the same parent take over")
        b_d = self.make_block(fork, D)
        node.submitblock(ToHex(b_d))
        assert_equal(node.getbestblockhash(), a_d.hash)  # equal work, first seen wins
        b_d1 = self.make_block(b_d.hash, D + 1)
        node.submitblock(ToHex(b_d1))
        assert_equal(node.getbestblockhash(), b_d1.hash)
        mempool = node.getrawmempool()
        self.log.info("    mempool after re-org: %s", mempool)
        assert claim.hash not in mempool, "expired claim must not come back into the mempool"
        assert other.hash in mempool, "a tx whose deadline has not passed comes back into the mempool"
        assert_raises_rpc_error(-26, "bad-txns-expired", node.sendrawtransaction, ToHex(claim))
        self.log.info("    a block D+2 on chain B containing the old claim is rejected")
        self.assert_block_rejected([claim], "bad-txns-expired")
        self.log.info("    on chain B the buyer refunds instead")
        refund = self.refund(coin, redeem, D)
        node.sendrawtransaction(ToHex(refund))
        self.mine([refund, FromHex(CTransaction(), node.getrawtransaction(other.hash))])
        assert_equal(node.getrawmempool(), [])

        self.log.info("[6] Re-org at the boundary: claim in A_D, chain B re-mines it in its own block D (still valid)")
        D = node.getblockcount() + 4
        coin, redeem = self.lock(D)
        self.mine_to(D - 1)
        fork = node.getbestblockhash()
        claim = self.claim(coin, redeem, expiry=D)
        node.sendrawtransaction(ToHex(claim))
        a_d = self.mine([claim])
        b_d = self.make_block(fork, D, [claim])
        node.submitblock(ToHex(b_d))
        b_d1 = self.make_block(b_d.hash, D + 1)
        node.submitblock(ToHex(b_d1))
        assert_equal(node.getbestblockhash(), b_d1.hash)
        assert_equal(node.getrawtransaction(claim.hash, True)["blockhash"], b_d.hash)

    def test_rules_off(self):
        self.log.info("Rules off (-expiryheight=-1): expiry-version transactions are rejected again")
        h = self.nodes[0].getblockcount()
        tx3 = self.p2pqh_spend(self.next_coin(), version=TX_EXPIRY_VERSION, expiry=h + 100)
        self.restart_node(0, extra_args=["-acceptnonstdtxn=0", "-expiryheight=-1"])
        node = self.nodes[0]
        assert_raises_rpc_error(-26, "version", node.sendrawtransaction, ToHex(tx3))
        self.stop_node(0)
        node.assert_start_raises_init_error(
            ["-expiryheight=-2"],
            "Error: Invalid -expiryheight, must be -1 (off) or a non-negative integer in the 32-bit range")


if __name__ == "__main__":
    TxExpiryTest().main()
