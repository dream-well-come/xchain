#!/usr/bin/env bash
# Run the R5 checks without restarting interactive services or overwriting the release logs.
set -eu
cd "$(dirname "$0")/../.."
export XCHAIN_PYTHON="${XCHAIN_PYTHON:-$PWD/.runtime/wallet-python/bin/python}"
export XCHAIN_BIN="${XCHAIN_BIN:-$PWD/.runtime/node/src/bitcoind}"
export XCHAIN_OPENSSL_LIB="${XCHAIN_OPENSSL_LIB:-$PWD/.runtime/lib/libcrypto.3.dylib}"
unset RC2_TEST_PORT TRANSFER_TEST_PORT NODE_OPTIONS
export TMPDIR="${QA_TMPDIR:-/tmp}"
out="${QA_LOG_DIR:-$PWD/logs/r5/retest}"
mkdir -p "$out"
phase=${1:-base}
status="$out/$phase.tsv"
printf 'suite\texit\tseconds\n' >"$status"
failures=0
run() {
  local label="$1" start=$SECONDS code=0
  shift
  "$@" >"$out/$label.log" 2>&1 || code=$?
  printf '%s\t%s\t%s\n' "$label" "$code" "$(( SECONDS - start ))" | tee -a "$status"
  if [[ "$code" != 0 ]]; then failures=$((failures+1)); fi
}
market_unit() (cd market/community && node --test --test-concurrency=2)
market_python() (cd market/community && "$XCHAIN_PYTHON" -B -m unittest discover -s rc2 -v)
mindpack_unit() (cd mindpack && node --import tsx --test --test-concurrency=2 test/*.test.ts)
case "$phase" in
  base)
    run runtime node --test scripts/runtime-config.test.mjs
    run mindpack mindpack_unit
    run market-js market_unit
    run sdk "${SDK_PYTHON:-$PWD/.runtime/python/bin/python}" -B -m unittest discover -s xchain/04-sdk-python/tests -v
    run market-py market_python
    run ledger "$XCHAIN_PYTHON" -B market/community/rc2/verify.py "$XCHAIN_BIN"
    ;;
  browser)
    run mode-ui env QA_LOG_DIR="$out" node scripts/qa/verify-mode-ui.cjs
    run purchase node market/community/verify-rc2.cjs "$XCHAIN_BIN"
    run automatic node market/community/verify-automatic.cjs "$XCHAIN_BIN"
    run chat node market/community/verify-chat.cjs
    run chat-multi node market/community/verify-chat-multi.cjs
    run chat-history node market/community/verify-chat-history.cjs
    run batch node market/community/verify-batch.cjs "$XCHAIN_BIN"
    run delivery env LARGE_DELIVERY=1 node market/community/verify-delivery.cjs "$XCHAIN_BIN"
    run transfer node market/community/verify-transfer.cjs
    run resume env LARGE_MIB=33 node market/community/verify-large.cjs "$XCHAIN_BIN"
    ;;
  network)
    network_tmp=$(mktemp -d /tmp/qa-network.XXXXXXXX)
    trap '"$XCHAIN_PYTHON" -IB -c "import shutil,sys; shutil.rmtree(sys.argv[1])" "$network_tmp"' EXIT
    run sync env TMPDIR="$network_tmp" VERIFY_LOGS="$out" bash scripts/verify-isolated.sh network
    ;;
  extra)
    run mode-matrix node --test --test-reporter=spec scripts/qa/mode-matrix.test.mjs
    run order-boundaries "$XCHAIN_PYTHON" -B scripts/qa/test_order_boundaries.py -v
    run budget-control "$XCHAIN_PYTHON" -B scripts/qa/test_budget_control.py -v
    run http-budget node scripts/qa/http-budget.mjs
    ;;
  *) echo "Usage: $0 base|browser|network|extra" >&2; exit 2 ;;
esac
[[ $failures -eq 0 ]]
