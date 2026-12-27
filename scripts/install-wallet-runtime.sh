#!/usr/bin/env bash
# Use a separate interpreter because the two RC2 wheels have the same distribution name and version.
set -euo pipefail
cd "$(dirname "$0")/.."
base=${WEB3AI_PYTHON:-python3.12}
if [[ -x .runtime/python/bin/python ]]; then base="$PWD/.runtime/python/bin/python"; fi
"$base" -IB -c 'import sys; assert sys.version_info[:2]==(3,12), "需要 Python 3.12"'
"$base" -IB scripts/check-wallet-sdk.py --before-install
"$base" -IB -m venv .runtime/wallet-python
wp=.runtime/wallet-python/bin/python
pip_install=("$wp" -IB -m pip --isolated --disable-pip-version-check --no-cache-dir install --no-index --only-binary=:all: --no-compile)
"${pip_install[@]}" --no-deps --force-reinstall wallet/upstream/sdk/packages/xchain_sdk_python-1.0.0rc2-py3-none-any.whl
"${pip_install[@]}" --find-links .runtime/wallet-wheels --require-hashes -r scripts/qa/wallet-api.lock
# The isolated test harness also imports the market's data-delivery module.
"${pip_install[@]}" --find-links .runtime/wheels cryptography==48.0.1
"$wp" -IB -m pip --isolated --disable-pip-version-check --no-cache-dir check
"$wp" -IB scripts/check-wallet-sdk.py
