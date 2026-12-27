// Copyright (c) 2026 The XCHAIN developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

#pragma once

#include <cstdint>

namespace Consensus {

/** Immutable consensus parameters, independent of relay and miner preferences.
 *  Script bytes, individual values, and total stack entries are distinct limits.
 *  Block floors feed ABLA at genesis. The ceiling is also a disk-format guard.
 *  Existing activation flags still govern PQ unlocking and legacy element sizes.
 */
struct CapacityLimits {
    int scriptBytes;
    int pqPushOnlyUnlockingBytes;
    unsigned int elementBytes;
    int stackItems;
    uint64_t transactionBytes;
    uint64_t xcprivBlockFloor;
    uint64_t xctest2BlockFloor;
    uint64_t xctestBlockFloor;
    uint64_t xcscaleBlockFloor;
    uint64_t blockCeiling;
};

// V1 is the sole defined profile. Never edit it to activate a new limit.
// A later profile requires a consensus upgrade selected by block context,
// including historical replay, UTXO storage, mempool revalidation and ABLA.
// No configuration selects the profile. There is no scheduled transition.
inline constexpr CapacityLimits CAPACITY_V1{
    .scriptBytes = 10'000,
    .pqPushOnlyUnlockingBytes = 20'000,
    .elementBytes = 10'000,
    .stackItems = 1'000,
    .transactionBytes = 1'000'000,
    .xcprivBlockFloor = 32'000'000,
    .xctest2BlockFloor = 32'000'000,
    .xctestBlockFloor = 8'000'000,
    .xcscaleBlockFloor = 512'000'000,
    .blockCeiling = 2'000'000'000,
};

// Private open-capacity candidate. A new chain identity from genesis, never
// selected by a runtime option. V1 byte values above remain legacy references.
// Blob budgets are distinct from integer operand width (still 10,000 bytes).
namespace Open {
inline constexpr uint32_t valueBytes = 32u * 1024 * 1024;
inline constexpr uint64_t pushBytesPerInput = 48u * 1024 * 1024;
inline constexpr int64_t pointsPerInput = 64'000'000;
inline constexpr int64_t hashRoundsPerInput = 524'288;
inline constexpr uint64_t maxWireBytes = CAPACITY_V1.blockCeiling;
} // namespace Open
} // namespace Consensus
