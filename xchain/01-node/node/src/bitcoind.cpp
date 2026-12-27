// Copyright (c) 2009-2010 Satoshi Nakamoto
// Copyright (c) 2009-2018 The Bitcoin Core developers
// Copyright (c) 2017-2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

#if defined(HAVE_CONFIG_H)
#include <config/bitcoin-config.h>
#endif

#include <chainparams.h>
#include <consensus/capacity.h>
#include <clientversion.h>
#include <compat.h>
#include <config.h>
#include <consensus/pq_domain.h>
#include <fs.h>
#include <httprpc.h>
#include <httpserver.h>
#include <init.h>
#include <interfaces/chain.h>
#include <noui.h>
#include <rpc/server.h>
#include <shutdown.h>
#include <util/strencodings.h>
#include <util/syserror.h>
#include <util/system.h>
#include <util/threadnames.h>
#include <walletinitinterface.h>

#include <cstdio>

const std::function<std::string(const char *)> G_TRANSLATION_FUN = nullptr;

/* Introduction text for doxygen: */

/*! \mainpage Developer documentation
 *
 * \section intro_sec Introduction
 *
 * This is the developer documentation of Bitcoin Cash Node
 * (https://www.bitcoincashnode.org/). Bitcoin Cash Node is a client for the
 * digital currency called Bitcoin Cash (https://www.bitcoincash.org/), which
 * enables instant payments to anyone, anywhere in the world. Bitcoin Cash uses
 * peer-to-peer technology to operate with no central authority: managing
 * transactions and issuing money are carried out collectively by the network.
 *
 * The software is a community-driven open source project, released under the
 * MIT license.
 *
 * \section Navigation
 * Use the buttons <code>Namespaces</code>, <code>Classes</code> or
 * <code>Files</code> at the top of the page to start navigating the code.
 */

static void WaitForShutdown() {
    while (!ShutdownRequested()) {
        MilliSleep(200);
    }
    Interrupt();
}

//////////////////////////////////////////////////////////////////////////////
//
// Start
//
static bool AppInit(int argc, char *argv[]) {
    // FIXME: Ideally, we'd like to build the config here, but that's currently
    // not possible as the whole application has too much global state. However,
    // this is a first step.
    auto &config = GetMutableConfig();
    RPCServer rpcServer;
    HTTPRPCRequestProcessor httpRPCRequestProcessor(config, rpcServer);

    NodeContext node;
    node.chain = interfaces::MakeChain();

    bool fRet = false;

    util::ThreadSetInternalName("init");

    //
    // Parameters
    //
    // If Qt is used, parameters/bitcoin.conf are parsed in qt/bitcoin.cpp's
    // main()
    SetupServerArgs();
    std::string error;
    if (!gArgs.ParseParameters(argc, argv, error)) {
        fprintf(stderr, "Error parsing command line arguments: %s\n",
                error.c_str());
        return false;
    }

    // Process help and version before taking care about datadir
    if (HelpRequested(gArgs) || gArgs.IsArgSet("-version")) {
        std::string strUsage =
            PACKAGE_NAME " Daemon xchain-v1-testnet2 version " + FormatFullVersion() + "\n";

        if (gArgs.IsArgSet("-version")) {
            strUsage += FormatParagraph(LicenseInfo());
        } else {
            strUsage += "\nUsage:  bitcoind [options]                     "
                        "Start " PACKAGE_NAME " Daemon\n";

            strUsage += "\n" + gArgs.GetHelpMessage();
        }

        fprintf(stdout, "%s", strUsage.c_str());
        return true;
    }

    // This candidate changes PQ verification from the first block. Do not reuse
    // an installed node's default data directory, configuration or chain state.
    if (!gArgs.IsArgSet("-datadir") || gArgs.GetArg("-datadir", "").empty()) {
        fprintf(stderr, "xchain-v1-testnet2 requires an explicit isolated -datadir.\n");
        return false;
    }

    try {
        if (!fs::is_directory(GetDataDir(false))) {
            fprintf(stderr,
                    "Error: Specified data directory \"%s\" does not exist.\n",
                    gArgs.GetArg("-datadir", "").c_str());
            return false;
        }
        if (!gArgs.ReadConfigFiles(error)) {
            fprintf(stderr, "Error reading configuration file: %s\n",
                    error.c_str());
            return false;
        }
        // Check for -testnet or -regtest parameter (Params() calls are only
        // valid after this clause)
        try {
            const auto net = gArgs.GetChainName();
            // Include the selected network section when validating startup
            // options, before constructing or applying chain parameters.
            gArgs.SelectConfigNetwork(net);
            if ((net != CBaseChainParams::REGTEST && net != CBaseChainParams::XCPRIV &&
                 net != CBaseChainParams::XCTEST2) ||
                gArgs.IsArgSet("-blocksdir") || gArgs.IsArgSet("-indexdir")) {
                fprintf(stderr, "xchain-v1-testnet2 requires regtest, xcpriv or xctest2 and a self-contained datadir.\n");
                return false;
            }
            // A fresh profile has a single activation schedule. Otherwise an
            // override could silently restore V1 script execution on live coins.
            for (const char *flag : {"-pqsigheight", "-expiryheight", "-upgrade11activationheight",
                                     "-upgrade12activationheight"}) {
                if (gArgs.IsArgSet(flag) && gArgs.GetArg(flag, std::string{}) != "0") {
                    fprintf(stderr, "xchain-v1-testnet2 does not allow a custom activation for %s.\n", flag);
                    return false;
                }
            }
            // The public-test profile has a fixed inherited upgrade schedule.
            // Private and regression networks retain their test overrides.
            if (net == CBaseChainParams::XCTEST2) {
                for (const char *flag : {"-upgrade9activationheight", "-upgrade10activationheight",
                                         "-axionactivationtime", "-upgrade2027activationtime"}) {
                    if (gArgs.IsArgSet(flag)) {
                        fprintf(stderr, "xchain-v1-testnet2 does not allow a custom activation for %s.\n", flag);
                        return false;
                    }
                }
            }
            if (gArgs.IsArgSet("-xchainrelaybytes")) {
                const int64_t bytes = gArgs.GetArg("-xchainrelaybytes", int64_t{0});
                if (bytes < 1 || uint64_t(bytes) > Consensus::Open::maxWireBytes) {
                    fprintf(stderr, "xchain-v1-testnet2: invalid local relay size.\n");
                    return false;
                }
            }
            SelectParams(net);
        } catch (const std::exception &e) {
            fprintf(stderr, "Error: %s\n", e.what());
            return false;
        }

        // Make sure we create the net-specific data directory early on: if it
        // is new, this has a side effect of also creating
        // <datadir>/<net>/wallets/.
        //
        // TODO: this should be removed once GetDataDir() no longer creates the
        // wallets/ subdirectory.
        // See more info at:
        // https://reviews.bitcoinabc.org/D3312
        const auto dir = GetDataDir(true);
        const auto identity = dir / "xchain-v1.id";
        const std::string expected = "xchain-v1-testnet2:" + Params().NetworkIDString() + ":" +
                                     std::string(pqsig::TransactionContext()) +
                                     (Params().NetworkIDString() == CBaseChainParams::XCTEST2 ?
                                         ":" + Params().GetConsensus().hashGenesisBlock.ToString() : "");
        // Reject old chain data before opening databases, writing logs or starting RPC.
        auto compatible = [&]() {
            if (fs::is_symlink(identity)) return false;
            if (fs::exists(identity)) {
                if (!fs::is_regular_file(identity) || fs::file_size(identity) != expected.size() + 1) return false;
                std::string line;
                fs::ifstream input(identity, std::ios::binary);
                return bool(std::getline(input, line)) && line == expected;
            }
            if (fs::exists(dir / "chainstate") || fs::exists(dir / "indexes") ||
                fs::exists(dir / "mempool.dat")) return false;
            // AppInitParameterInteraction creates an empty blocks/index before
            // the datadir lock. Permit only those empty directories, never DB files.
            const auto blocks = dir / "blocks";
            if (fs::is_symlink(blocks)) return false;
            if (!fs::exists(blocks)) return true;
            if (!fs::is_directory(blocks)) return false;
            for (const auto &entry : fs::directory_iterator(blocks)) {
                const auto &path = entry.path();
                if (path.filename() != "index" || fs::is_symlink(path) ||
                    !fs::is_directory(path) || !fs::is_empty(path)) return false;
            }
            return true;
        };
        if (!compatible()) {
            fprintf(stderr, "xchain-v1-testnet2 refuses incompatible chain state. Use a fresh directory.\n");
            return false;
        }

        // Error out when loose non-argument tokens are encountered on command
        // line
        for (int i = 1; i < argc; i++) {
            if (!IsSwitchChar(argv[i][0])) {
                fprintf(stderr,
                        "Error: Command line contains unexpected token '%s', "
                        "see bitcoind -h for a list of options.\n",
                        argv[i]);
                return false;
            }
        }

        // -server defaults to true for bitcoind but not for the GUI so do this
        // here
        gArgs.SoftSetBoolArg("-server", true);
        // Set this early so that parameter interactions go to console
        InitLogging();
        InitParameterInteraction();
        if (!AppInitBasicSetup()) {
            // InitError will have been called with detailed error, which ends
            // up on console
            return false;
        }
        if (!AppInitParameterInteraction(config)) {
            // InitError will have been called with detailed error, which ends
            // up on console
            return false;
        }
        if (!AppInitSanityChecks()) {
            // InitError will have been called with detailed error, which ends
            // up on console
            return false;
        }
        if (gArgs.GetBoolArg("-daemon", false)) {
#if HAVE_DECL_DAEMON
#if defined(MAC_OSX)
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wdeprecated-declarations"
#endif
            fprintf(stdout, "Bitcoin server starting\n");

            // Daemonize
            if (daemon(1, 0)) {
                // don't chdir (1), do close FDs (0)
                fprintf(stderr, "Error: daemon() failed: %s\n", SysErrorString(errno).c_str());
                return false;
            }
#if defined(MAC_OSX)
#pragma GCC diagnostic pop
#endif
#else
            fprintf(
                stderr,
                "Error: -daemon is not supported on this operating system\n");
            return false;
#endif // HAVE_DECL_DAEMON
        }

        // Lock data directory after daemonization
        if (!AppInitLockDataDirectory()) {
            // If locking the data directory failed, exit immediately
            return false;
        }
        if (!compatible()) {
            fprintf(stderr, "xchain-v1-testnet2 data directory changed during startup.\n");
            return false;
        }
        if (!fs::exists(identity)) {
            fs::ofstream marker(identity, std::ios::binary);
            marker << expected << '\n';
            marker.close();
            if (!marker || !compatible()) {
                fprintf(stderr, "xchain-v1-testnet2 could not persist its chain identity.\n");
                return false;
            }
        }
        fRet = AppInitMain(config, rpcServer, httpRPCRequestProcessor, node);
    } catch (const std::exception &e) {
        PrintExceptionContinue(&e, "AppInit()");
    } catch (...) {
        PrintExceptionContinue(nullptr, "AppInit()");
    }

    if (!fRet) {
        Interrupt();
    } else {
        WaitForShutdown();
    }
    Shutdown(node);

    return fRet;
}

int main(int argc, char *argv[]) {
#ifdef WIN32
    util::WinCmdLineArgs winArgs;
    std::tie(argc, argv) = winArgs.get();
#endif
    SetupEnvironment();

    // Connect bitcoind signal handlers
    noui_connect();

    return (AppInit(argc, argv) ? EXIT_SUCCESS : EXIT_FAILURE);
}
