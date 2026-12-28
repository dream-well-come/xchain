#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
ulimit -c 0
: "${WEB3AI_PUBLIC_ORIGIN:?missing origin}" "${WEB3AI_LITE_HOME:?missing storage}" "${XCHAIN_PYTHON:?missing runtime}"
[[ "$WEB3AI_PLUGIN" == team && "$XCHAIN_PYTHON" == "$PWD/.runtime/wallet-python/bin/python" && $EUID != 0 ]]
case "${1-}" in
  init|claim)
    : "${WEB3AI_CLAIM_HOME:?missing private storage}"
    exec "$XCHAIN_PYTHON" -IB scripts/team/lite_site.py "--$1"
    ;;
  check|health|web)
    node --input-type=module <<'JS'
import { seedConfig, privateBoard } from './market/community/rc2/seed.mjs';
import { DatabaseSync } from 'node:sqlite';
const site = seedConfig(process.env, 'scripts/team/lite_site.py', process.env.XCHAIN_STORE);
privateBoard(process.env.WEB3AI_LITE_HOME);
console.log('xctest2', site.origin, 'wallet SHA-256', site.wallet.sha256);
JS
    "$XCHAIN_PYTHON" -IB scripts/check-wallet-sdk.py
    if [[ "$1" != web ]]; then
      exec "$XCHAIN_PYTHON" -IB - "$1" <<'PY'
from pathlib import Path
import sys
sys.path.insert(0, str(Path('scripts/team').resolve()))
import lite_site, lite_bridge
home, _ = lite_site.configure()
with lite_site.team() as reader:
    rules = reader.rules()
    print('xctest2 height', rules['next_height'] - 1)
    if sys.argv[1] == 'health':
        pulse = lite_site.request(home/'pulse.sock', op='teamHealth')
        if (not pulse.get('ready') or pulse['tip'] != rules['tip']
                or pulse['height'] != rules['next_height'] - 1 or not 0 <= pulse['ageMs'] <= 30000):
            sys.exit('领款服务或链尖尚未同步，请复查后再接单')
        print('claimant OK')
PY
    fi
    exec node market/community/rc2/server.mjs --provider "$PWD/scripts/team/lite_site.py"
    ;;
  *) echo 'Usage: bash deploy/seed/start.sh init|check|health|claim|web' >&2; exit 2 ;;
esac
