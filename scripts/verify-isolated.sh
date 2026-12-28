#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
export XCHAIN_BIN="${XCHAIN_BIN:-$root/.runtime/node/src/bitcoind}"
export XCHAIN_PYTHON="${XCHAIN_PYTHON:-$root/.runtime/wallet-python/bin/python}"
export PORT=44173
export XCHAIN_OPENSSL_LIB="${XCHAIN_OPENSSL_LIB:-$root/.runtime/lib/libcrypto.3.dylib}"
phase=${1:?Pass ui, market, or network}
logs="${VERIFY_LOGS:-$root/logs}"
mkdir -p "$logs"
logs=$(cd "$logs" && pwd)
failures=0
run() {
  local name=$1
  shift
  if "$@" > "$logs/$name.log" 2>&1; then
    echo "PASS $name"
  else
    echo "FAIL $name (see $logs/$name.log)"
    failures=$((failures + 1))
  fi
}
unified_pid=
stop_launcher() {
  if [[ -n "$unified_pid" ]]; then
    kill -TERM "$unified_pid" 2>/dev/null || true
    wait "$unified_pid" || true
    unified_pid=
  fi
}
start_launcher() {
  node start.mjs --isolated > "$logs/start-rc2.log" 2>&1 &
  unified_pid=$!
  trap stop_launcher EXIT
  for attempt in {1..370}; do
    if grep -q 'Web3AI 已就绪' "$logs/start-rc2.log"; then return; fi
    if ! kill -0 "$unified_pid" 2>/dev/null; then break; fi
    sleep 0.5
  done
  cat "$logs/start-rc2.log" >&2
  exit 1
}

case "$phase" in
  ui)
    start_launcher
    run ui-rc2 node scripts/verify-ui.cjs --lite
    run layout-rc2 node scripts/verify-layout.cjs --lite
    stop_launcher
    # These three fixtures supply their own demo snapshots, never a plugin session.
    node market/community/demo/server.js > "$logs/demo-fixtures.log" 2>&1 &
    unified_pid=$!
    for attempt in {1..40}; do
      if grep -q 'DataSovereign' "$logs/demo-fixtures.log"; then break; fi
      sleep 0.1
    done
    kill -0 "$unified_pid" || exit 1
    run browser-owner node market/community/verify-owner.cjs
    run browser-edit node market/community/verify-edit.cjs
    run browser-notifications node market/community/verify-notifications.cjs
    stop_launcher
    run mindpack-handoff node scripts/qa/run-handoff.mjs
    ;;
  market)
    run listing-refresh node scripts/qa/verify-listing-refresh.cjs "$XCHAIN_BIN"
    run rc2-trade node market/community/verify-rc2.cjs "$XCHAIN_BIN"
    run rc2-automatic node market/community/verify-automatic.cjs "$XCHAIN_BIN"
    run chat node market/community/verify-chat.cjs
    run chat-multi node market/community/verify-chat-multi.cjs
    run chat-history node market/community/verify-chat-history.cjs
    run rc2-verify "$XCHAIN_PYTHON" -B market/community/rc2/verify.py "$XCHAIN_BIN"
    run rc2-batch node market/community/verify-batch.cjs "$XCHAIN_BIN"
    run rc2-delivery env LARGE_DELIVERY=1 node market/community/verify-delivery.cjs "$XCHAIN_BIN"
    run demo-transfer node market/community/verify-transfer.cjs
    ;;
  network)
    work=$(mktemp -d "${TMPDIR:-/tmp}/web3ai-network.XXXXXXXX")
    binaries=$(dirname "$XCHAIN_BIN")
    run node-protocol-sync "$XCHAIN_PYTHON" -B xchain/05-testnet/protocol_sync.py --bin "$binaries" --work "$work/protocol"
    run node-rehearse "$XCHAIN_PYTHON" -B xchain/05-testnet/rehearse.py --bin "$binaries" --work "$work/rehearse"
    ;;
  *) echo 'Pass ui, market, or network' >&2; exit 2 ;;
esac
(( failures == 0 ))
