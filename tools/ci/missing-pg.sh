#!/usr/bin/env bash
# Assert this exact preflight refusal, not just any failing command.
set -euo pipefail
cd "$(dirname "$0")/../.."
empty=$(mktemp -d)
trap 'rm -rf -- "$empty"' EXIT
status=0
CI_PG_BIN="$empty" DATABASE_URL=postgres://invalid.example/never \
  python3 -I -B tools/ci/gate.py >"$empty/result" 2>&1 || status=$?
cat "$empty/result"
[[ $status == 1 ]]
grep -Fxq 'Non-cloud gate refused: native PostgreSQL 18.7 required: postgres not found' \
  "$empty/result"
