// Copyright (c) 2026 The XCHAIN developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

// XCHAIN latest-inclusion height: expiry-version (0x58430001) transactions carry nExpiryHeight (0 = no limit). Covers the wire format,
// the consensus check at the boundary heights, activation, the signature hash commitment, OP_TXEXPIRYHEIGHT and the
// relay-policy version check.

#include <amount.h>
#include <chainparams.h>
#include <consensus/activation.h>
#include <consensus/params.h>
#include <consensus/tx_verify.h>
#include <consensus/validation.h>
#include <policy/policy.h>
#include <primitives/transaction.h>
#include <script/interpreter.h>
#include <script/script.h>
#include <script/script_error.h>
#include <script/script_execution_context.h>
#include <script/script_flags.h>
#include <streams.h>
#include <version.h>

#include <test/setup_common.h>

#include <boost/test/unit_test.hpp>

namespace {

constexpr int32_t V = TX_EXPIRY_VERSION;

CMutableTransaction MakeTx(int32_t version, uint32_t expiry) {
    CMutableTransaction mtx;
    mtx.nVersion = version;
    mtx.nExpiryHeight = expiry;
    mtx.vin.resize(1);
    mtx.vin[0].prevout = COutPoint(TxId(uint256S("0101010101010101010101010101010101010101010101010101010101010101")), 0);
    mtx.vout.resize(1);
    mtx.vout[0].nValue = 10000 * SATOSHI;
    mtx.vout[0].scriptPubKey = CScript() << OP_DUP << OP_HASH160 << std::vector<uint8_t>(20, 0x42) << OP_EQUALVERIFY
                                         << OP_CHECKSIG;
    return mtx;
}

std::vector<uint8_t> Ser(const CMutableTransaction &mtx) {
    CDataStream ss(SER_NETWORK, PROTOCOL_VERSION);
    ss << mtx;
    return {ss.begin(), ss.end()};
}

CMutableTransaction Deser(const std::vector<uint8_t> &bytes) {
    CDataStream ss(bytes, SER_NETWORK, PROTOCOL_VERSION);
    CMutableTransaction mtx;
    ss >> mtx;
    BOOST_CHECK(ss.empty());
    return mtx;
}

/** Reject reason of ContextualCheckTransaction, or "" if it passes. */
std::string Check(const Consensus::Params &params, const CMutableTransaction &mtx, int height) {
    CValidationState state;
    const CTransaction tx(mtx);
    if (ContextualCheckTransaction(params, tx, state, height, /* nLockTimeCutoff */ 0, /* MTP */ 0)) {
        return "";
    }
    return state.GetRejectReason();
}

struct OverrideGuard {
    ~OverrideGuard() { ::g_ExpiryHeightOverride.reset(); }
};

} // namespace

BOOST_FIXTURE_TEST_SUITE(tx_expiry_tests, BasicTestingSetup)

BOOST_AUTO_TEST_CASE(serialization) {
    // Version 3 is an ordinary (pre-existing) encoding again: no extra field.
    BOOST_CHECK_EQUAL(Ser(MakeTx(3, 0)).size(), Ser(MakeTx(2, 0)).size());
    BOOST_CHECK_EQUAL(Deser(Ser(MakeTx(3, 77))).nExpiryHeight, 0U);

    // Version 2: the in-memory field is never serialized, so it does not reach the wire or the txid.
    const CMutableTransaction v2 = MakeTx(2, 0);
    CMutableTransaction v2dirty = MakeTx(2, 99);
    BOOST_CHECK(Ser(v2) == Ser(v2dirty));
    BOOST_CHECK(v2.GetId() == v2dirty.GetId());
    BOOST_CHECK_EQUAL(Deser(Ser(v2dirty)).nExpiryHeight, 0U);

    // Expiry version: 4 extra bytes after nLockTime, little-endian, covered by the txid.
    const CMutableTransaction v3 = MakeTx(V, 0x01020304);
    const auto bytes = Ser(v3);
    BOOST_CHECK_EQUAL(bytes.size(), Ser(MakeTx(V, 0)).size());
    BOOST_CHECK_EQUAL(bytes.size(), Ser(v2).size() + 4);
    BOOST_CHECK(std::vector<uint8_t>(bytes.end() - 4, bytes.end()) == (std::vector<uint8_t>{4, 3, 2, 1}));
    const CMutableTransaction back = Deser(bytes);
    BOOST_CHECK_EQUAL(back.nVersion, V);
    BOOST_CHECK_EQUAL(back.nExpiryHeight, 0x01020304U);
    BOOST_CHECK(back.GetId() == v3.GetId());
    BOOST_CHECK(MakeTx(V, 7).GetId() != MakeTx(V, 8).GetId());

    // The immutable transaction keeps the field and its hash agrees.
    const CTransaction tx(v3);
    BOOST_CHECK_EQUAL(tx.nExpiryHeight, 0x01020304U);
    BOOST_CHECK(tx.GetId() == v3.GetId());
    BOOST_CHECK_EQUAL(CMutableTransaction(tx).nExpiryHeight, 0x01020304U);

    // An expiry-version encoding cut short before the field does not decode.
    std::vector<uint8_t> truncated(bytes.begin(), bytes.end() - 4);
    CDataStream ss(truncated, SER_NETWORK, PROTOCOL_VERSION);
    CMutableTransaction out;
    BOOST_CHECK_THROW(ss >> out, std::ios_base::failure);
}

BOOST_AUTO_TEST_CASE(contextual_check_boundaries) {
    const auto chain = CreateChainParams(CBaseChainParams::REGTEST);
    const Consensus::Params &params = chain->GetConsensus();
    BOOST_CHECK_EQUAL(params.expiryHeight, 0);

    // Valid in blocks up to and including the expiry height, invalid from the next one.
    BOOST_CHECK_EQUAL(Check(params, MakeTx(V, 100), 1), "");
    BOOST_CHECK_EQUAL(Check(params, MakeTx(V, 100), 99), "");
    BOOST_CHECK_EQUAL(Check(params, MakeTx(V, 100), 100), "");
    BOOST_CHECK_EQUAL(Check(params, MakeTx(V, 100), 101), "bad-txns-expired");
    BOOST_CHECK_EQUAL(Check(params, MakeTx(V, 100), 1000000), "bad-txns-expired");
    BOOST_CHECK_EQUAL(Check(params, MakeTx(V, 1), 1), "");
    BOOST_CHECK_EQUAL(Check(params, MakeTx(V, 1), 2), "bad-txns-expired");
    BOOST_CHECK_EQUAL(Check(params, MakeTx(V, 0xffffffff), 0x7fffffff), "");

    // 0 means no limit.
    BOOST_CHECK_EQUAL(Check(params, MakeTx(V, 0), 1000000), "");

    // Versions 1 and 2 are unaffected; a stray in-memory value on them is refused.
    BOOST_CHECK_EQUAL(Check(params, MakeTx(1, 0), 1000000), "");
    BOOST_CHECK_EQUAL(Check(params, MakeTx(2, 0), 1000000), "");
    BOOST_CHECK_EQUAL(Check(params, MakeTx(2, 5), 1), "bad-txns-expiry-version");

    // Other versions are still invalid, including 3 (which carries no extra field) and the neighbours of V.
    BOOST_CHECK_EQUAL(V, 0x58430001);
    BOOST_CHECK_EQUAL(Check(params, MakeTx(3, 0), 10), "bad-txns-version");
    BOOST_CHECK_EQUAL(Check(params, MakeTx(4, 0), 10), "bad-txns-version");
    BOOST_CHECK_EQUAL(Check(params, MakeTx(V - 1, 0), 10), "bad-txns-version");
    BOOST_CHECK_EQUAL(Check(params, MakeTx(V + 1, 0), 10), "bad-txns-version");
    BOOST_CHECK_EQUAL(Check(params, MakeTx(0, 0), 10), "bad-txns-version");
}

BOOST_AUTO_TEST_CASE(activation) {
    OverrideGuard guard;
    const auto chain = CreateChainParams(CBaseChainParams::REGTEST);
    const Consensus::Params &params = chain->GetConsensus();

    // Activation height 50: the first block enforcing (and allowing) the expiry version is 51.
    ::g_ExpiryHeightOverride.emplace(50);
    BOOST_CHECK_EQUAL(Check(params, MakeTx(V, 0), 50), "bad-txns-version");
    BOOST_CHECK_EQUAL(Check(params, MakeTx(V, 0), 51), "");
    BOOST_CHECK_EQUAL(Check(params, MakeTx(V, 60), 61), "bad-txns-expired");

    // Turned off: the expiry version is invalid, as before this change.
    ::g_ExpiryHeightOverride.emplace(Consensus::EXPIRY_DISABLED_HEIGHT);
    BOOST_CHECK_EQUAL(Check(params, MakeTx(V, 0), 1000), "bad-txns-version");
    ::g_ExpiryHeightOverride.reset();

    // Fresh isolated xChain development chains share regtest's inclusive cutoff.
    const auto priv = CreateChainParams(CBaseChainParams::XCPRIV);
    BOOST_CHECK_EQUAL(priv->GetConsensus().expiryHeight, 0);
    BOOST_CHECK_EQUAL(Check(priv->GetConsensus(), MakeTx(V, 1), 1), "");
    BOOST_CHECK_EQUAL(Check(priv->GetConsensus(), MakeTx(V, 1), 2), "bad-txns-expired");

    // This private build does not activate expiry on any public chain.
    for (const auto &net : {CBaseChainParams::MAIN, CBaseChainParams::XCTEST, CBaseChainParams::XCSCALE}) {
        const auto other = CreateChainParams(net);
        BOOST_CHECK_EQUAL(other->GetConsensus().expiryHeight, Consensus::EXPIRY_DISABLED_HEIGHT);
        const int h = std::max(other->GetConsensus().upgrade9Height + 2, 2);
        BOOST_CHECK_EQUAL(Check(other->GetConsensus(), MakeTx(V, 0), h), "bad-txns-version");
    }
}

BOOST_AUTO_TEST_CASE(sighash_commits_to_expiry) {
    const CTxOut spent(50000 * SATOSHI, CScript() << OP_TRUE);
    const CScript code = CScript() << OP_TRUE;
    const uint32_t flags = STANDARD_SCRIPT_VERIFY_FLAGS | SCRIPT_ENABLE_EXPIRY;
    auto hash = [&](const CMutableTransaction &mtx, SigHashType type) {
        const ScriptExecutionContext context{0, spent, mtx};
        return SignatureHash(ByteView(code.begin(), code.end()), context, type, nullptr, flags).signatureHash;
    };
    for (const SigHashType type : {SigHashType().withFork(), SigHashType().withFork().withAnyoneCanPay(),
                                   SigHashType(), SigHashType().withBaseType(BaseSigHashType::NONE).withFork()}) {
        BOOST_CHECK(hash(MakeTx(V, 10), type) != hash(MakeTx(V, 11), type));
        BOOST_CHECK(hash(MakeTx(V, 10), type) == hash(MakeTx(V, 10), type));
        // Version 2 never commits to the (unserialized) field.
        BOOST_CHECK(hash(MakeTx(2, 0), type) == hash(MakeTx(2, 9), type));
    }
}

BOOST_AUTO_TEST_CASE(op_txexpiryheight) {
    const CTxOut spent(50000 * SATOSHI, CScript() << OP_TRUE);
    const uint32_t on = STANDARD_SCRIPT_VERIFY_FLAGS | SCRIPT_ENABLE_EXPIRY;
    const uint32_t off = STANDARD_SCRIPT_VERIFY_FLAGS;
    BOOST_CHECK_EQUAL(GetOpName(OP_TXEXPIRYHEIGHT), "OP_TXEXPIRYHEIGHT");
    BOOST_CHECK_EQUAL(int(OP_TXEXPIRYHEIGHT), 0xbf);

    auto run = [&](const CMutableTransaction &mtx, uint32_t flags, bool withContext, StackT &stack) {
        ScriptExecutionContextOpt context;
        if (withContext) context.emplace(0, spent, mtx);
        const ContextOptSignatureChecker checker(context);
        ScriptError err = ScriptError::OK;
        EvalScript(stack, CScript() << OP_TXEXPIRYHEIGHT, flags, checker, &err);
        return err;
    };

    for (const uint32_t expiry : {0U, 1U, 127U, 128U, 500000U, 0x7fffffffU, 0xffffffffU}) {
        StackT stack;
        BOOST_CHECK(run(MakeTx(V, expiry), on, true, stack) == ScriptError::OK);
        BOOST_REQUIRE_EQUAL(stack.size(), 1U);
        BOOST_CHECK(stack[0].vec() == CScriptNum::fromInt(int64_t{expiry}).value().getvch());
    }
    {
        // A version-2 tx reads as 0 ("no deadline"), which the locked-payment claim path refuses.
        StackT stack;
        BOOST_CHECK(run(MakeTx(2, 0), on, true, stack) == ScriptError::OK);
        BOOST_REQUIRE_EQUAL(stack.size(), 1U);
        BOOST_CHECK(stack[0].vec().empty());
    }
    {
        StackT stack;
        BOOST_CHECK(run(MakeTx(V, 5), off, true, stack) == ScriptError::BAD_OPCODE);
    }
    {
        StackT stack;
        BOOST_CHECK(run(MakeTx(V, 5), on, false, stack) == ScriptError::CONTEXT_NOT_PRESENT);
    }
}

BOOST_AUTO_TEST_CASE(relay_policy_version) {
    const CTransaction v3(MakeTx(V, 100));  // expiry version
    std::string reason;
    BOOST_CHECK(!IsStandardTx(v3, reason, STANDARD_SCRIPT_VERIFY_FLAGS));
    BOOST_CHECK_EQUAL(reason, "version");
    reason.clear();
    BOOST_CHECK(IsStandardTx(v3, reason, STANDARD_SCRIPT_VERIFY_FLAGS | SCRIPT_ENABLE_EXPIRY));
    BOOST_CHECK_EQUAL(reason, "");
    const CTransaction tx3(MakeTx(3, 0));
    BOOST_CHECK(!IsStandardTx(tx3, reason, STANDARD_SCRIPT_VERIFY_FLAGS | SCRIPT_ENABLE_EXPIRY));
    BOOST_CHECK_EQUAL(reason, "version");
    const CTransaction v4(MakeTx(4, 0));
    BOOST_CHECK(!IsStandardTx(v4, reason, STANDARD_SCRIPT_VERIFY_FLAGS | SCRIPT_ENABLE_EXPIRY));
    BOOST_CHECK_EQUAL(reason, "version");
}

BOOST_AUTO_TEST_SUITE_END()
