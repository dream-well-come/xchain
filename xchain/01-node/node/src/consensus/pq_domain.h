// Copyright (c) 2026 The XCHAIN developers
// Distributed under the MIT software license, see the accompanying file COPYING.
#pragma once

#include <stdexcept>
#include <string>
#include <string_view>

void SelectParams(const std::string &network);

namespace pqsig {
// xcmain is reserved. The inherited BCH networks keep their own domain and
// unchanged activation rules; none becomes an xChain mainnet by this mapping.
inline constexpr struct Domain {
    std::string_view network;
    std::string_view context;
} domains[] = {
    {"xcmain",  "XCHAIN-main-tx-v1"},
    {"xctest2", "XCHAIN-xctest2-tx-v1"},
    {"xctest",  "XCHAIN-test-tx-v1"},
    {"xcscale", "XCHAIN-xcscale-tx-v1"},
    {"xcpriv",  "XCHAIN-xcpriv-tx-v1"},
    {"regtest", "XCHAIN-regtest-tx-v1"},
    {"main",    "XCHAIN-bch-main-tx-v1"},
    {"test",    "XCHAIN-bch-test-tx-v1"},
    {"test4",   "XCHAIN-bch-test4-tx-v1"},
    {"scale",   "XCHAIN-bch-scale-tx-v1"},
    {"chip",    "XCHAIN-bch-chip-tx-v1"},
};

static_assert([] {
    for (const auto &a : domains) {
        if (a.network.empty() || a.context.empty() || a.context.size() > 255) return false;
        for (const auto &b : domains) {
            if (&a != &b && (a.network == b.network || a.context == b.context)) return false;
        }
    }
    return true;
}(), "Networks require unique non-empty ML-DSA contexts of at most 255 bytes");

inline std::string_view ContextForNetwork(std::string_view network) {
    for (const auto &d : domains) {
        if (d.network == network) return d.context;
    }
    throw std::invalid_argument("No xChain transaction context registered for network");
}

// Set alongside the chain parameters during single-threaded startup, before
// any wallet, mempool or validation worker runs. Unconfigured libraries fail
// closed, and do not depend on the node's configuration or translation units.
class TxDomain final {
    friend void ::SelectParams(const std::string &network);
    inline static std::string_view active{};
public:
    static std::string_view Get() noexcept { return active; }
};

inline std::string_view TransactionContext() noexcept {
    return TxDomain::Get();
}

} // namespace pqsig
