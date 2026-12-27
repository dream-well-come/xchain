#!/usr/bin/env bash
# The Intel Mac bundle contains the tarballs verified against package-lock.json.
set -euo pipefail
cd "$(dirname "$0")/.."
options=(--include=dev --ignore-scripts --no-audit --no-fund)
if [[ "$(uname -sm)" == 'Darwin x86_64' && -d .runtime/wallet-npm/_cacache/content-v2 ]]; then
  options+=(--offline --cache "$PWD/.runtime/wallet-npm")
  echo "Installing locked wallet dependencies offline"
fi
npm --prefix wallet/upstream/extension ci "${options[@]}"
node scripts/build-wallet.mjs
