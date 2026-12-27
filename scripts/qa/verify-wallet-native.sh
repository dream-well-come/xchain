#!/usr/bin/env bash
# Run the upstream extension tests against the SDK installed by install-runtime.sh.
# Keep the wallet test sources pristine. The optional argument is a local copy
# of wallet/upstream/extension with the same locked dependencies installed.
set -euo pipefail
cd "$(dirname "$0")/../.."
extension=${1:-wallet/upstream/extension}
export XCHAIN_PYTHON="${WALLET_QA_API_PYTHON:-$PWD/.runtime/wallet-python/bin/python}"
export XCHAIN_OPENSSL_LIB="${XCHAIN_OPENSSL_LIB:-$PWD/.runtime/lib/libcrypto.3.dylib}"
unset NODE_OPTIONS NODE_PATH
if [[ ! -f "$extension/node_modules/typescript/bin/tsc" || ! -d "$extension/node_modules/tsx" ]]; then
  echo "请先在 wallet/upstream/extension 运行 npm ci --ignore-scripts --no-audit --no-fund" >&2
  exit 2
fi

"$XCHAIN_PYTHON" -IB scripts/check-wallet-sdk.py
"$XCHAIN_PYTHON" -IB - <<'PY'
from platform import python_version
from xchain import crypto

info = crypto.check_environment()
assert info["sign_verify"] and info["network"] == "xctest2"
print("Python", python_version(), info["version"], info["algorithm"], "xctest2 sign/verify OK")
PY

cd "$extension"
node --version
node node_modules/typescript/bin/tsc --version
node node_modules/typescript/bin/tsc --noEmit
echo "TypeScript --noEmit OK"
node --import tsx --test --test-reporter=spec tests/*.test.ts
