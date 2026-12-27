#!/usr/bin/env bash
# Build both dedicated Chrome packages from the exact wallet checkout.
set -euo pipefail
cd "$(dirname "$0")/.."
python3 -IB scripts/check-wallet-sdk.py --before-install
options=(--include=dev --ignore-scripts --no-audit --no-fund)
if [[ "$(uname -sm)" == 'Darwin x86_64' && -d .runtime/wallet-npm/_cacache/content-v2 ]]; then
  mkdir -p .stage/wallet-npm/_cacache
  if [[ ! -d .stage/wallet-npm/_cacache/content-v2 ]]; then
    cp -R .runtime/wallet-npm/_cacache/content-v2 .stage/wallet-npm/_cacache/
  fi
  options+=(--offline --cache "$PWD/.stage/wallet-npm")
  echo "Installing locked wallet dependencies offline"
fi
npm --prefix wallet/upstream/extension ci "${options[@]}"
node scripts/build-wallet.mjs
