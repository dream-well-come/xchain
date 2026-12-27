#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
deps=${XCHAIN_DEPS:?Set XCHAIN_DEPS to the directory containing native dependencies}
deps=$(cd "$deps" && pwd)
export XCHAIN_DEPS="$deps"
export XCHAIN_BUILD="${XCHAIN_BUILD:-$root/.runtime/node}"
export PATH="$deps/bin:$PATH" PKG_CONFIG_PATH="$deps/lib/pkgconfig" CMAKE_PREFIX_PATH="$deps"
export PYTHONDONTWRITEBYTECODE=1 LC_ALL=C
if [[ $(uname -s) != Darwin || ! -x "$deps/bin/clang++" ]]; then
  exec bash "$root/xchain/01-node/verify/build.sh"
fi

# The Intel macOS host uses Clang 18 from the dependency prefix.
export SDKROOT
SDKROOT=$(xcrun --sdk macosx --show-sdk-path)
src="$root/xchain/01-node/node"
cmake -S "$src" -B "$XCHAIN_BUILD" -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_CXX_FLAGS_RELEASE="-O0 -g0" -DCMAKE_C_FLAGS_RELEASE="-O1 -g0" \
  -DCMAKE_C_COMPILER=/usr/bin/clang -DCMAKE_CXX_COMPILER="$deps/bin/clang++" \
  -DCMAKE_OSX_SYSROOT="$SDKROOT" -DCMAKE_OSX_DEPLOYMENT_TARGET=13.0 \
  -DOPENSSL_ROOT_DIR="$deps" -DGMP_ROOT="$deps" -DPython_EXECUTABLE="$(command -v python3)" \
  -D__IS_NATIVE_BUILD=1 -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
  -DEvent_event_LIBRARY="$deps/lib/libevent_extra.dylib" \
  -DCMAKE_BUILD_RPATH="$deps/lib" \
  -DCMAKE_CXX_STANDARD_LIBRARIES="$(/usr/bin/clang -print-resource-dir)/lib/darwin/libclang_rt.osx.a $deps/lib/libevent_core.dylib" \
  -DBUILD_BITCOIN_WALLET=OFF -DBUILD_BITCOIN_QT=OFF -DBUILD_BITCOIN_ZMQ=OFF \
  -DBUILD_BITCOIN_SEEDER=OFF -DENABLE_NATPMP=OFF -DENABLE_UPNP=OFF \
  -DENABLE_TEST=ON -DENABLE_MAN=OFF -DENABLE_WERROR=OFF
mkdir -p "$XCHAIN_BUILD/src/crypto"
inc="$src/src/crypto/mldsa"
clang -dynamiclib -std=c99 -O2 -fvisibility=default -I"$inc" \
  -DMLD_CONFIG_PARAMETER_SET=44 -DMLD_CONFIG_NAMESPACE_PREFIX=xc_mldsa44 \
  "$inc/mldsa_native.c" "$root/xchain/01-node/verify/test_rng_darwin.c" -o "$XCHAIN_BUILD/src/crypto/libxc_mldsa44.so"
cmake --build "$XCHAIN_BUILD" --target bitcoind bitcoin-cli bitcoin-tx test_bitcoin -j "${JOBS:-4}"
