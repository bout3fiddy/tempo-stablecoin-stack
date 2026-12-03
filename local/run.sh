#!/usr/bin/env bash
# The stack on this machine, in Docker only, with its own new token on Tempo's Moderato testnet.
# This script is the containers' entry point; run the stack through Compose from the repository:
#
#   docker compose -f local/compose.yaml up --build    first run takes about five minutes
#   open http://localhost:3000                         use localhost, not 127.0.0.1 (passkeys)
#   docker compose -f local/compose.yaml exec app cat /state/operator     operator login
#   docker compose -f local/compose.yaml down          stop; keeps the token and the ledger
#   docker compose -f local/compose.yaml down -v       delete them; the next up starts over
#
# Port 3000 taken? Set DEMOUSD_PORT=3001 (any port) for every command, e.g. before `up`.
#
# `secrets` makes this machine's five throwaway testnet keys (deployer, admin, issuer, treasury,
# sponsor), the database password and the operator login. `setup` funds the setup accounts from
# the Moderato faucet, creates the token, mint controller, roles and fee liquidity with those
# keys (chain/bootstrap), seeds the sponsor with a $20 corporate deposit, publishes the manifest
# the app runs from and builds the wallet for it. Every step resumes after a failure: run `up`
# again. `serve` runs the app at http://localhost:3000. Nothing is shared with demousd.example.
set -euo pipefail
umask 077
cd /app

K=/state/keys W=/state/bootstrap V=/state/vault X=/state/work P=/state/public
export BOOTSTRAP_HOME=$W

# Chain refusals caused only by which validator proposed the latest finalized block. Moderato
# rotates proposers and only some route fees in the pinned token, so these are retried.
ROTATING='missing finalized fee recipient|validator has no explicit fee route|unexpected validator fee route'

say() { printf '==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
die() {
  printf 'local/run.sh: %s\n' "$*" >&2
  exit 1
}
err() { head -c 400 "$X/err" 2> /dev/null; }
sha() { sha256sum "$1" | cut -d' ' -f1; }
hex() { od -An -tx1 -N"$1" /dev/urandom | tr -d ' \n'; }
stamp() { date +%s%N; }

boot() { node --import tsx chain/bootstrap/cli.ts "$@"; }
off() { node --import tsx chain/bootstrap/offline.ts "$@"; }
signer() {
  case $1 in
    factory | controller) echo deployer ;;
    roles) echo admin ;;
    *) echo treasury ;;
  esac
}

# run OUT|- COMMAND...: stdout to OUT, stderr to $X/err; reruns refusals caused by the proposer.
run() {
  local out=$1 rc i
  shift
  for i in $(seq 1 200); do
    rc=0
    "$@" > "$X/out" 2> "$X/err" || rc=$?
    if ((rc != 0 && rc != 2)) && grep -qxE "$ROTATING" "$X/err"; then
      sleep 0.3
      continue
    fi
    [[ $out == - ]] || mv "$X/out" "$out"
    return "$rc"
  done
  die "no finalized block with this deployment's fee route after 200 tries"
}

# plan OUT COMMAND CONFIG: the read-only planner (chain/deploy/cli.ts) with the trusted role
# checkpoint once there is one. Exit 2 means not ready. Being read-only, it is retried on errors.
plan() {
  local out=$1 rc try
  shift
  for try in 1 2 3 4; do
    rc=0
    if [[ -s $X/page.json ]]; then
      run "$out" env DEMOUSD_ROLE_CHECKPOINT="$X/page.json" \
        DEMOUSD_ROLE_CHECKPOINT_SHA256="$(sha "$X/page.json")" \
        node --import tsx chain/deploy/cli.ts "$@" || rc=$?
    else
      run "$out" node --import tsx chain/deploy/cli.ts "$@" || rc=$?
    fi
    ((rc == 1 && try < 4)) || return "$rc"
    sleep 3
  done
}

# Every planner check rescans role grants from a trusted checkpoint page and must reach the
# finalized head within 16,000 blocks (about 2.5 hours), so advance it before each use.
checkpoint() {
  local cfg=$1 last through i
  for i in $(seq 1 200); do
    last=0
    [[ -s $X/page.json ]] && last=$(jq -er .checkpoint.throughBlock "$X/page.json")
    plan "$X/page.new" checkpoint "$cfg" || die "role checkpoint failed: $(err)"
    through=$(jq -er .checkpoint.throughBlock "$X/page.new")
    mv "$X/page.new" "$X/page.json"
    ((through - last < 16000)) && return
  done
}

# A closed-journal backup in separate storage; submit compares it to the live journal.
snapshot() {
  SNAP=$(mktemp -d "$V/snapshot.XXXXXXXX")/bootstrap.snapshot
  boot backup "$SNAP" > /dev/null
}

service_env() {
  DATABASE_URL="postgres://postgres:$(< /dbpass/password)@db:5432/demousd"
  ISSUER_PRIVATE_KEY=$(< "$K/issuer")
  SPONSOR_PRIVATE_KEY=$(< "$K/sponsor")
  export DATABASE_URL ISSUER_PRIVATE_KEY SPONSOR_PRIVATE_KEY
}

secrets() {
  local role
  install -d -m 0700 "$K" "$W" "$V" "$X" "$P" /state/done
  for role in deployer admin issuer treasury sponsor; do
    [[ -s $K/$role && -s $W/$role.addr ]] && continue
    [[ ! -e $W/base.json ]] || die "the $role key is missing after setup began; run down -v"
    rm -f "$K/$role" "$W/$role.addr"
    off new-key "$K/$role" > "$W/$role.addr"
  done
  [[ -s /state/operator ]] || {
    hex 24 > /state/operator.new && mv /state/operator.new /state/operator
  }
  # PostgreSQL reads its password file as its own user.
  [[ -s /dbpass/password ]] || {
    (umask 022 && hex 24 > /dbpass/password.new) && mv /dbpass/password.new /dbpass/password
  }
}

# Freeze the deployment (actors, fee route, salt and floors) and fund the setup accounts.
configure() {
  local role
  if [[ ! -s $W/base.json ]]; then
    say "configure: five new accounts, live fee route"
    # minGas, minReserve, minSponsor, liquidityUnits, maxFeeUnits, in six-decimal units.
    run - node --import tsx chain/bootstrap/setup.ts configure \
      5000000 10000000 1000000 25000000 5000000 || die "configure failed: $(err)"
  fi
  if [[ ! -e $W/bootstrap.sqlite ]]; then
    boot init "$W/base.json"
    snapshot
  fi
  for role in deployer admin issuer treasury; do
    [[ -e /state/done/faucet-$role ]] && continue
    say "faucet: $role"
    run "$X/faucet-$role.json" node --import tsx chain/bootstrap/setup.ts faucet "$role" ||
      die "the Moderato faucet did not fund the $role account: $(err)"
    : > "/state/done/faucet-$role"
  done
}

# A reservation left by an interrupted run is expired, never signed later or reused.
expire() {
  local i
  note "$1: expiring the reservation of an interrupted run (up to six minutes)"
  for i in $(seq 1 36); do
    if run "$X/$1.expired.json" boot expire "$1"; then
      snapshot
      return
    fi
    sleep 10
  done
  die "$1: the interrupted reservation could not be expired: $(err)"
}

# One setup stage (chain/bootstrap/policy.ts): plan, reserve, sign with its own key, submit, verify.
stage() {
  local s=$1 f hash i
  if run "$X/$s.receipts.json" boot verify "$s"; then
    note "$s: finalized"
    return
  fi
  say "$s"
  if ! boot status "$s" > /dev/null 2>&1; then
    if boot review "$s" "$W/$s.$(stamp).reserved" > /dev/null 2>&1; then expire "$s"; fi
    f=$s.$(stamp)
    run "$W/$f.cfg" boot config "$s" || die "$s: config refused: $(err)"
    run "$W/$f.pins" boot context "$s" || die "$s: context refused: $(err)"
    [[ $s == factory ]] || checkpoint "$W/$f.cfg"
    plan "$W/$f.plan" "$s" "$W/$f.cfg" || die "$s: planner refused: $(err)"
    run - boot export "$s" "$W/$f.plan" "$W/$f.review" || die "$s: export refused: $(err)"
    snapshot
    hash=$(off sign "$s" "$W/base.json" "$W/$f.pins" "$W/$f.review" "$(sha "$W/$f.review")" \
      "$K/$(signer "$s")" "$W/$f.blob") || die "$s: signing refused"
    run - boot import "$s" "$W/$f.blob" "$hash" || die "$s: import refused: $(err)"
  fi
  snapshot
  run "$X/$s.submit.json" boot submit "$s" "$SNAP" || die "$s: submit refused: $(err)"
  for i in $(seq 1 60); do
    if run "$X/$s.receipts.json" boot verify "$s"; then
      note "$s: finalized"
      return
    fi
    sleep 2
  done
  die "$s: not finalized after two minutes: $(err)"
}

# After the four stages only the sponsor's demousd float may be missing. Saved once: after the
# seed, `boot config preseed` and `boot verify liquidity` refuse because supply is no longer zero.
preseed() {
  local rc=0
  say "pre-seed check"
  run "$X/preseed.json" boot config preseed || die "pre-seed config refused: $(err)"
  checkpoint "$X/preseed.json"
  plan "$X/preflight.json" preflight "$X/preseed.json" || rc=$?
  ((rc == 2)) || die "the pre-seed preflight should be not ready: $(err)"
  jq -e '.chainId == 42431 and .ready == false and .state.supply == "0" and
    .reasons == ["insufficient demousd sponsor float"]' "$X/preflight.json" > /dev/null ||
    die "the pre-seed preflight reports more than the missing sponsor float"
  run - boot check-lp-anchor "$X/preflight.json" || die "LP anchor check refused: $(err)"
  mv "$X/preseed.json" "$W/preseed-config.json"
}

# The seed linked to its bank credit, cash movement, finalized mint and delivery: the hosted first
# run's seedProof (server/main/first-run.ts). The funded obligation and delivery name the token's
# `mint` log; the controller's `Minted` log for the same reference is in that transaction, sent
# by the issuer. The counts hold only before the first payment, so the proof is saved once.
PROOF_JS=$(
  cat << 'EOF'
import pg from 'pg'
const [sponsor, token, controller, issuer] = ['SEED_SPONSOR', 'SEED_TOKEN', 'SEED_CONTROLLER',
  'SEED_ISSUER'].map((name) => process.env[name].toLowerCase())
const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
await client.connect()
const { rows } = await client.query(
  `SELECT o.id::text AS "depositId",o.reference::text AS ref,o.units::text AS "seedUnits",
    e.tx_hash::text AS "sponsorMintHash",b.id::text AS "bankReceiptId",
    o.recipient::text AS sponsor
  FROM operations o JOIN funded_obligations f ON f.operation_id=o.id
  JOIN bank_movements b ON b.id=f.credit_id AND b.operation_id=o.id
  JOIN cash_movements c ON c.bank_id=b.id JOIN finalized_events e ON e.id=f.minted_event_id
  JOIN finalized_events k ON k.tx_hash=e.tx_hash AND k.block_hash=e.block_hash
    AND k.chain_id=e.chain_id AND k.operation_id=o.id AND k.event_type='Minted'
  JOIN delivery_receipts d ON d.operation_id=o.id AND d.event_id=e.id AND d.tx_hash=e.tx_hash
  JOIN signed_attempts a ON a.operation_id=o.id AND a.network_hash=e.tx_hash
  JOIN issuance_attempts i ON i.attempt_id=a.id
  WHERE o.kind='corporate_deposit' AND o.state='finalized' AND o.chain_id=42431
    AND o.request_key='corporate-seed-001' AND o.owner=$1 AND o.recipient=o.owner
    AND o.token=$2 AND o.controller=$3 AND b.alias='fake:treasury' AND b.kind=o.kind
    AND b.cents=2000 AND c.delta_cents=b.cents AND o.units=20000000 AND e.operation_id=o.id
    AND e.chain_id=o.chain_id AND e.event_type='mint' AND e.emitter=o.token
    AND e.fields->>'to'=o.owner AND e.fields->>'amount'=o.units::text AND k.emitter=o.controller
    AND k.fields->>'ref'=o.reference AND k.fields->>'recipient'=o.owner
    AND k.fields->>'units'=o.units::text AND d.emitter=o.token AND d.block_hash=e.block_hash
    AND d.disposition='delivered' AND d.actual_credited_address=o.owner AND d.units=o.units
    AND a.sender=$4 AND (SELECT count(*) FROM operations)=1
    AND (SELECT count(*) FROM bank_movements)=1 AND (SELECT count(*) FROM signed_attempts)=1
    AND (SELECT sum(delta_cents) FROM cash_movements)=2000 LIMIT 2`,
  [sponsor, token, controller, issuer],
)
await client.end()
for (const row of rows) console.log(JSON.stringify(row))
EOF
)

# The sponsor's $20 corporate deposit, issued by the app's own funded mint path.
seed() {
  local cfg=$W/preseed-config.json rc=0 i
  say "sponsor seed: \$20 corporate deposit"
  SEED_SPONSOR=$(jq -er .sponsor "$cfg")
  export SEED_SPONSOR
  checkpoint "$cfg"
  plan "$X/seed.preflight.json" preflight "$cfg" || rc=$?
  ((rc == 0 || rc == 2)) || die "seed preflight failed: $(err)"
  jq -e '.chainId == 42431 and (.reasons - ["insufficient demousd sponsor float"]) == []' \
    "$X/seed.preflight.json" > /dev/null || die "the seed preflight is not ready"
  run - boot check-lp-anchor "$X/seed.preflight.json" || die "LP anchor check refused: $(err)"
  # The request key makes a rerun resume the same deposit instead of starting a second one.
  for i in 1 2 3 4 5 6; do
    if (service_env && PREFLIGHT_PATH=$X/seed.preflight.json exec node --import tsx \
      server/main/index.ts seed corporate-seed-001 20.00); then
      break
    fi
    ((i < 6)) || die "the sponsor seed is still pending; run up again to resume it"
    sleep 10
  done
  SEED_TOKEN=$(jq -er .token "$X/seed.preflight.json")
  SEED_CONTROLLER=$(jq -er .controller "$X/seed.preflight.json")
  SEED_ISSUER=$(< "$W/issuer.addr")
  export SEED_TOKEN SEED_CONTROLLER SEED_ISSUER
  (service_env && exec node --input-type=module -e "$PROOF_JS") > "$X/seed.next" ||
    die "could not read the seed proof"
  jq -es 'length == 1 and .[0].seedUnits == "20000000" and (.[0].bankReceiptId != null)' \
    "$X/seed.next" > /dev/null || die "the ledger does not hold exactly the finalized seed"
  mv "$X/seed.next" "$X/seed.json"
}

# The manifest the app runs from, built from the pre-seed config and the seed proof.
manifest() {
  local seed=$X/seed.json
  say "manifest"
  jq -es --slurpfile p "$seed" 'select(length == 1 and ($p | length) == 1) | .[0]
    | select((.sponsor | ascii_downcase) == $p[0].sponsor)
    | . + ($p[0] | {depositId, seedUnits, sponsorMintHash})' \
    "$W/preseed-config.json" > "$W/funded.cfg" || die "the seed proof does not match the config"
  checkpoint "$W/funded.cfg"
  plan "$X/ready.json" preflight "$W/funded.cfg" || die "the funded preflight is not ready: $(err)"
  jq -e '.ready == true and .reasons == [] and .state.supply == "20000000" and
    .position.sponsorBalance == .state.supply' "$X/ready.json" > /dev/null ||
    die "the funded preflight disagrees with the seed"
  run - boot check-lp-anchor "$X/ready.json" || die "LP anchor check refused: $(err)"
  plan "$X/candidate.json" manifest "$W/funded.cfg" || die "manifest planning failed: $(err)"
  run - boot check-lp-anchor "$X/candidate.json" || die "LP anchor check refused: $(err)"
  jq -e --slurpfile p "$seed" '.ready == true and .schemaVersion == 1 and
    .state.supply == $p[0].seedUnits and .sponsorSeed == {depositId: $p[0].depositId,
    ref: $p[0].ref, units: $p[0].seedUnits, mintHash: $p[0].sponsorMintHash}' \
    "$X/candidate.json" > /dev/null || die "the manifest does not carry the seed"
  mv "$X/candidate.json" "$P/moderato.json"
}

# The wallet is built for this deployment (web/deployment.ts), so it is built here, not in the
# image. Rebuilt only when the deployment or the wallet's files change.
web() {
  local pin key
  pin=$(jq -c '{chainId, decimals, token, controller, sponsor, explorer: .explorerBase,
    maxFeeUnits: "100000"}' "$P/moderato.json")
  key="$pin $(find web -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -c1-16)"
  if [[ -s /web/index.html && $(cat /web/.key 2> /dev/null) == "$key" ]]; then return; fi
  say "wallet build"
  # The container is read-only, so web/vite.config.ts is loaded in memory instead of being bundled
  # to a temporary file under node_modules.
  VITE_DEMOUSD_DEPLOYMENT=$pin node_modules/.bin/vite build web --configLoader runner \
    --outDir /web --emptyOutDir \
    > "$X/web-build.log" 2>&1 || {
    tail -20 "$X/web-build.log" >&2
    die "the wallet build failed"
  }
  printf '%s\n' "$key" > /web/.key
}

setup() {
  local s
  if [[ ! -s $P/moderato.json ]]; then
    if [[ ! -s $X/seed.json ]]; then
      if [[ ! -s $W/preseed-config.json ]]; then
        configure
        for s in factory controller roles liquidity; do stage "$s"; done
        preseed
      fi
      seed
    fi
    manifest
  fi
  web
  say "demoUSD token $(jq -r .token "$P/moderato.json") on Moderato"
  note "wallet:   $APP_ORIGIN (open it as localhost; passkeys are bound to that name)"
  note "operator: docker compose -f local/compose.yaml exec app cat /state/operator"
}

serve() {
  [[ -s $P/moderato.json && -s web/dist/index.html ]] || die "setup has not finished"
  service_env
  ADMIN_CREDENTIAL=$(< /state/operator)
  export ADMIN_CREDENTIAL MANIFEST_PATH=$P/moderato.json HOST=0.0.0.0 PORT=3000
  exec node --import tsx server/main/index.ts
}

case ${1:-} in
  secrets) secrets ;;
  setup) setup ;;
  serve) serve ;;
  *) die "usage: local/run.sh secrets | setup | serve (run it through local/compose.yaml)" ;;
esac
