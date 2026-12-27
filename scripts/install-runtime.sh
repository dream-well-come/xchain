#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
python_bin=${WEB3AI_PYTHON:-python3.12}
if [[ $(uname -sm) != 'Darwin x86_64' ]]; then
  echo '预编译包适用于 Intel macOS。其他环境请按 README 从源码构建。' >&2
  exit 2
fi
"$python_bin" -c 'import sys; assert sys.version_info[:2] == (3, 12), "需要 Python 3.12"'
"$python_bin" -m venv .runtime/python
.runtime/python/bin/python -IB -m pip --isolated --disable-pip-version-check --no-cache-dir install --no-index --force-reinstall --find-links .runtime/wheels \
  'cryptography==48.0.1' .runtime/wheels/xchain_sdk_python-1.0.0rc2-py3-none-any.whl
bash scripts/install-wallet-runtime.sh
.runtime/node/src/bitcoind -version
