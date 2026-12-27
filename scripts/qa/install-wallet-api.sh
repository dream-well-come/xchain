#!/usr/bin/env bash
# Retain the R6 entry point. R7 installs the official team SDK in its own venv.
set -euo pipefail
cd "$(dirname "$0")/../.."
exec bash scripts/install-wallet-runtime.sh
