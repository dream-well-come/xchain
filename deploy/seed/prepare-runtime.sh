#!/usr/bin/env bash
# Run in a staged release before starting either service. The SDK needs a
# system OpenSSL 3.5+ or XCHAIN_OPENSSL_LIB pointing to a trusted libcrypto.
set -euo pipefail
cd "$(dirname "$0")/../.."
base=${WEB3AI_PYTHON:-python3.12}
"$base" -IB - <<'PY'
import platform, sys
if (sys.platform != 'linux' or platform.machine() != 'x86_64' or platform.libc_ver()[0] != 'glibc'
        or sys.implementation.name != 'cpython' or sys.version_info[:2] != (3, 12)):
    sys.exit('需要 Linux x86_64、glibc 和 CPython 3.12（含 venv）')
PY
"$base" -IB scripts/check-wallet-sdk.py --before-install
source_args=(--index-url https://pypi.org/simple)
if [[ -n ${WEB3AI_WHEELHOUSE:-} ]]; then
  [[ -d $WEB3AI_WHEELHOUSE ]] || { echo '请指定本地 wheel 目录' >&2; exit 1; }
  source_args=(--no-index --find-links "$WEB3AI_WHEELHOUSE")
fi
"$base" -IB -m venv .runtime/wallet-python
python=.runtime/wallet-python/bin/python
export PIP_CONFIG_FILE=/dev/null
pip=("$python" -IB -m pip --isolated --disable-pip-version-check --no-cache-dir)
"${pip[@]}" install "${source_args[@]}" --only-binary=:all: --require-hashes \
  --force-reinstall --no-compile -r deploy/seed/linux.lock
"${pip[@]}" check
"$python" -IB scripts/check-wallet-sdk.py

# Exercise the actual hosted imports and both ML-DSA implementations with a
# disposable key. No service, network, user wallet or installation key is opened.
WEB3AI_PUBLIC_ORIGIN=https://market.example.org "$python" -IB - <<'PY'
from pathlib import Path
import secrets, sys
from xchain import verify
from xchain.crypto import check_environment
sys.path.insert(0, str(Path('scripts/team').resolve()))
import lite_site, lite_bridge
from seed import ClaimKey

info = check_environment('xctest2')
key = ClaimKey(secrets.token_bytes(32))
digest = secrets.token_bytes(32)
if not verify(key.pubkey, digest, key.sign(digest), 'xctest2'):
    sys.exit('团队 SDK 与独立领款服务的 ML-DSA-44 验签不一致')
print('xctest2 ML-DSA-44 OK', info['version'])
PY
