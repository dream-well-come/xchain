#!/bin/bash
# Out-of-tree developer build. Point XCHAIN_DEPS to a local dependency prefix.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")/.." && pwd)
src="$here/node"
build=${XCHAIN_BUILD:-"$here/../../build"}
deps=${XCHAIN_DEPS:?Set XCHAIN_DEPS to the local directory containing include and lib}
export PKG_CONFIG_PATH="$deps/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
export CMAKE_PREFIX_PATH="$deps${CMAKE_PREFIX_PATH:+:$CMAKE_PREFIX_PATH}"
export PYTHONDONTWRITEBYTECODE=1
extra=("-DCMAKE_BUILD_RPATH=$deps/lib")
if [[ $(uname -s) == Darwin && -f "$deps/lib/libevent_extra.dylib" ]]; then
  # Use only one libevent core with the same pthread library.
  extra+=( "-DEvent_event_LIBRARY:FILEPATH=$deps/lib/libevent_extra.dylib" "-DCMAKE_EXE_LINKER_FLAGS:STRING=-L\"$deps/lib\" -levent_core" )
fi
cmake -S "$src" -B "$build" -G Ninja -DCMAKE_BUILD_TYPE=Release \
 -DCMAKE_CXX_FLAGS_RELEASE="-O1 -g0" -DCMAKE_C_FLAGS_RELEASE="-O1 -g0" \
 -DOPENSSL_ROOT_DIR="$deps" -DPython_EXECUTABLE="$(command -v python3)" \
 -DBUILD_BITCOIN_WALLET=OFF -DBUILD_BITCOIN_QT=OFF -DBUILD_BITCOIN_ZMQ=OFF \
 -DBUILD_BITCOIN_SEEDER=OFF -DENABLE_NATPMP=OFF -DENABLE_UPNP=OFF \
 -DENABLE_TEST=ON -DENABLE_MAN=OFF -DENABLE_WERROR=OFF "${extra[@]}"
if [[ $(uname -s) == Darwin ]]; then
  mkdir -p "$build/src/crypto"
  inc="$src/src/crypto/mldsa"
  clang -dynamiclib -std=c99 -O2 -fvisibility=default -I"$inc" \
    -DMLD_CONFIG_PARAMETER_SET=44 -DMLD_CONFIG_NAMESPACE_PREFIX=xc_mldsa44 \
    "$inc/mldsa_native.c" "$here/verify/test_rng_darwin.c" -o "$build/src/crypto/libxc_mldsa44.so"
else
  cmake --build "$build" --target mldsa44_testshared -j 2
fi
cmake --build "$build" --target bitcoind bitcoin-cli bitcoin-tx test_bitcoin -j "${JOBS:-6}"
