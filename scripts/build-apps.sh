#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
cp ui/workspace.{css,js} mindpack/public/
cp ui/workspace.{css,js} market/community/src/
npm --prefix mindpack ci
npm --prefix mindpack run build
bash scripts/build-wallet.sh
find market/community/src market/community/demo market/community/rc2 -type f \( -name '*.js' -o -name '*.mjs' \) -exec sh -c 'for source do node --check "$source" || exit; done' sh {} +
python3 -m venv .runtime/python
# Build into a fresh directory so the upstream script can safely be rerun.
wheel_dir=$(mktemp -d "$root/.runtime/sdk.XXXXXXXX")
bash xchain/04-sdk-python/build-wheel.sh "$wheel_dir/dist"
.runtime/python/bin/python -m pip install cryptography==48.0.1 "$wheel_dir"/dist/*.whl
# The bundled API dependencies target the same Intel Mac runtime as install-runtime.sh.
if [[ "$(uname -sm)" == 'Darwin x86_64' ]] && .runtime/python/bin/python -IB -c 'import sys; sys.exit(sys.version_info[:2] != (3, 12))'; then
  bash scripts/install-wallet-runtime.sh
fi
