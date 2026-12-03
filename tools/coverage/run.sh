#!/bin/sh
# Run with sh from a trusted, disposable checkout. stdout is reserved for one JSON object.
set -eu
if [ "$#" -ne 2 ]; then
  echo 'Usage: sh tools/coverage/run.sh postgres FULL_SHA' >&2
  exit 2
fi
case "$1" in postgres) ;; *) exit 2 ;; esac
case "$2" in *[!0-9a-f]*) exit 2 ;; esac
[ "${#2}" = 40 ] || exit 2

# Refuse even empty settings. Do this before launching Node, Docker or any tests. Never echo values.
unsafe='DATABASE_URL|PG[A-Z_0-9]*|POSTGRES[A-Z_0-9]*|RECOVERY_[A-Z_0-9]+|DEMOUSD_[A-Z_0-9]+'
unsafe="$unsafe|DOCKER_[A-Z_0-9]+|NODE_OPTIONS|NODE_V8_COVERAGE"
unsafe="$unsafe|ISSUER_[A-Z_0-9]+|SPONSOR_[A-Z_0-9]+"
unsafe="$unsafe|ADMIN_CREDENTIAL|[A-Z_0-9]+_PRIVATE_KEY|AWS_[A-Z_0-9]+|JOURNEY_[A-Z_0-9]+"
if env | grep -Eq "^($unsafe)="; then
  echo 'Refused supplied database, runtime, service or credential settings.' >&2
  exit 2
fi
cd "$(dirname "$0")/../.."
# No user dotenv, libpq service files, Docker contexts, Node hooks or inherited service inputs.
exec env -i PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" sh -s -- "$@" <<'RUN'
set -eu
umask 077
export COVERAGE_MODE="$1" COVERAGE_REVISION="$2" TZ=UTC
work=$(mktemp -d "${TMPDIR%/}/demousd-coverage.XXXXXXXX")
export HOME="$work" TMPDIR="$work" TSX_DISABLE_CACHE=1
id=''
docker_local() { docker --host unix:///var/run/docker.sock "$@"; }
cleanup() {
  status=$?
  trap - EXIT
  if [ -n "$id" ]; then docker_local rm -f "$id" >/dev/null || status=1; fi
  rm -rf "$work" || status=1
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
if [ "$COVERAGE_MODE" = postgres ]; then
  POSTGRES_PASSWORD=$(node -p "require('node:crypto').randomBytes(24).toString('hex')")
  export POSTGRES_PASSWORD
  [ "${#POSTGRES_PASSWORD}" = 48 ] || exit 1
  id=$(docker_local run -d --rm --pull=never -e POSTGRES_PASSWORD -e POSTGRES_DB=demousd_recovery \
    --tmpfs /var/lib/postgresql -p 127.0.0.1::5432 postgres:18.7-trixie)
  n=0
  until docker_local exec "$id" pg_isready -h 127.0.0.1 -U postgres -d demousd_recovery >/dev/null; do
    n=$((n+1)); [ "$n" -lt 40 ] || exit 1
    sleep 1
  done
  binding=$(docker_local port "$id" 5432/tcp)
  case "$binding" in 127.0.0.1:*) ;; *) exit 1 ;; esac
  port=${binding#127.0.0.1:}
  case "$port" in ''|*[!0-9]*) exit 1 ;; esac
  [ "$port" -ge 1 ] && [ "$port" -le 65535 ] || exit 1
  url="postgres://postgres:$POSTGRES_PASSWORD@127.0.0.1:$port/demousd_recovery"
  export DATABASE_URL="$url" RECOVERY_DATABASE_URL="$url"
  unset POSTGRES_PASSWORD url
fi
set -- node --enable-source-maps --import tsx --experimental-test-coverage \
  --test-reporter=./tools/coverage/reporter.mjs --test-concurrency=2 --test-timeout=120000
while IFS= read -r file; do
  [ -f "$file" ] || { echo 'Stale product inventory.' >&2; exit 1; }
  set -- "$@" "--test-coverage-include=$file"
done <tools/coverage/product.txt
set -- "$@" --test '**/*.test.ts'
# Keep Node's exit status even when a failed run produces useful partial metrics.
"$@" 2>/dev/null || {
  status=$?
  echo 'Coverage run failed; inspect the summary if available. Raw stderr is withheld.' >&2
  exit "$status"
}
RUN
