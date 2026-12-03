#!/bin/sh
# Treasury operations are parked outside the operator console; this driver mounts
# server/admin/treasury.ts beside adminRoutes in its own server and drives /admin/treasury.
# From the repository root. Use the locked local packages and preinstalled Chromium; no installer.
set -eu
umask 077
scratch=$(mktemp -d "${TMPDIR:-/tmp}/fee-amm-browser.XXXXXXXX")
trap 'rm -rf "$scratch"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# No operator, DB, RPC, debugging, proxy or signing environment inherited by the test.
env -i PATH="$PATH" HOME="$HOME" TMPDIR="$scratch" \
  PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-}" \
  node --import tsx tools/fee-amm/browser/runner.ts
