#!/usr/bin/env bash
# Deploy the Stockholm demo wallet to https://demousd.example. Safe to rerun at any point: each step
# checks what is already in place and continues from there, including after a failure.
#
#   ./deploy.sh          run every step that is not already done
#   ./deploy.sh STEP     rerun one step: infra host source first-run manifest release start broker
#                        verify
#   ./deploy.sh recovery-key   print the authority's uncompressed SEC1 public key for pinning
#   ./deploy.sh recovery-db    initialize the dedicated RDS journal as the operator
#   ./deploy.sh recovery       resume the dedicated build, mTLS readiness probe and route
#   ./deploy.sh inbox    set up and read the demo operator's sandbox mailbox (demo_inbox below)
#   ./deploy.sh recovery-input DIR   write the hosted recovery journey's next mail or witness
#                        input into its private directory DIR (deploy/recovery/operator)
#   ./deploy.sh status   show recorded progress
#   ./deploy.sh local    run the wallet on this Mac at http://localhost:3000, live on Moderato
#   ./deploy.sh local restart | stop
#   ./deploy.sh journey  pay through the public wallet end to end (real testnet tokens, a few minutes)
#
# Every run reuses what has not changed: the run's contracts and seed are never redeployed,
# Terraform runs only when its inputs change, and the app image, app container and proxy are
# rebuilt or restarted only when their own files change.
#
# Runs on the operator's Mac. Host commands use SSM, not SSH. Only recovery-db opens a scoped
# SSM remote-host tunnel for the local TLS psql client; neither host receives the master secret.
# Opt in with wallet_recovery.{sender,private_cidrs,key_admin_arn} in staging.tfvars.json. The
# sender is a verified Stockholm SES mailbox with no configuration set on a DKIM-verified domain.
# Optional wallet_recovery.test_recipient restricts SES to one verified E2E mailbox (not public).
# Without it the authority mails any enrolled address, which needs SES production access in
# Stockholm; a demo_inbox is then the sender's own mailbox, so the sender keeps its identity.
# With wallet_recovery.demo_inbox=true, test_recipient is on a new subdomain such as
# holder@demo-inbox.demousd.example, received by Stockholm SES alone: run infra, then ./deploy.sh
# inbox until it prints mail and the recipient is verified (it lists the subdomain's Stockholm MX
# and three DKIM records to publish), then deploy. No other Region's SES is called. From an empty
# Stockholm SES, set sender to that same mailbox: the subdomain's one domain identity then signs.
# Rerun ./deploy.sh inbox, opening the printed verification link, until it reports that the
# strict SES preflight passes; only then does ./deploy.sh start anything that serves users.
# wallet_recovery.private_cidrs are two free aligned /24s or /26s of one size in the VPC.
# The recovery step also needs wallet_recovery.release.cap_units.
# wallet_recovery.recovery_period_seconds is 20 in Stockholm (integer 1..604800). It applies only
# to new replacement reviews: limited access expiry and the minimum wait to request full access.
# Use ./deploy.sh infra, then recovery-key; export RECOVERY_EXPECTED_SIGNER and the independently
# obtained RECOVERY_RDS_CA_SHA256 for $RUN_DIR/recovery/rds-ca.pem. Run recovery-db, then deploy.
# recovery-key, recovery-db and recovery wait at most 300s for the authority to reach SSM, then
# report its EC2 status, SSM state and session policy and what to do. Infra and inbox do not.
# Needs aws (logged in to the demo account), terraform, jq, git, node and npm, uv, curl and dig.
#
# Inputs are the private run directory written during provisioning (Terraform inputs, the
# first-run handoff and public setup). Progress, the seed proof, the manifest and the role
# checkpoint are kept in $RUN_DIR/deploy-sh. Neither directory belongs in Git.
#
# Stop any other deployment agent first. This script owns /opt/demousd, the first-run lane and the
# containers on the host while it runs.
set -euo pipefail

# Explicit Stockholm demo policy: a 60-second veto period on new reviews. The hosted acceptance
# journey vetoes one request, whose window opens at delivery: a veto copied by hand missed 20 s,
# and a scripted pickup from the demo inbox vetoed 9 s after delivery. Restore a day-long hold
# with STOCKHOLM_VETO_SECONDS=86400 ./deploy.sh recovery (retain it on later deployments).
STOCKHOLM_VETO_SECONDS=${STOCKHOLM_VETO_SECONDS-60}
RUN_ID=demousd-staging-c6b558f7f4aad4c4
ACCOUNT_ID=824648489183
DOMAIN=demousd.example
export AWS_REGION=eu-north-1 AWS_PROFILE=${AWS_PROFILE:-default} AWS_PAGER=''
RUN_DIR=${RUN_DIR:-$HOME/.local/state/demousd/hosted-staging/$RUN_ID}
STATE=$RUN_DIR/deploy-sh
REPO=$(cd "$(dirname "$0")" && pwd -P)

COMPOSE_URL=https://github.com/docker/compose/releases/download/v2.40.3/docker-compose-linux-x86_64
COMPOSE_SHA256=dba9d98e1ba5bfe11d88c99b9bd32fc4a0624a30fafe68eea34d61a3e42fd372
BUILDX_URL=https://github.com/docker/buildx/releases/download/v0.29.1/buildx-v0.29.1.linux-amd64
BUILDX_SHA256=7d2d7d6d4680aa349614965aaa33ccec43f1a9a21e908a5ce4cb6adfa5ad5141
HOST_VERSION=host-v2

# The Fee AMM pool broker relay (deploy/pool-broker): host user, socket directory, node image.
RELAY_USER=demousd-pool-relay
RELAY_DIR=/run/demousd-pool-broker
RELAY_IMAGE=node:24.14.0-bookworm-slim

# Chain refusals caused only by which validator proposed the latest finalized block. Moderato
# rotates proposers and only some route fees in the pinned token, so these are retried.
ROTATING='missing finalized fee recipient|validator has no explicit fee route|unexpected validator fee route'

say() { printf '\033[1m==> %s\033[0m\n' "$*" >&2; }
note() { printf '    %s\n' "$*" >&2; }
die() {
  printf '\033[31mdeploy.sh: %s\033[0m\n' "$*" >&2
  exit 1
}
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
define() { IFS= read -r -d '' "$1" || true; }
vars() {
  local v
  for v; do printf '%s=%q\n' "$v" "${!v}"; done
}

recorded() { [[ ${FORCE:-} != 1 && -f $STATE/done/$1 && $(cat "$STATE/done/$1") == "$2" ]]; }

# Content hashes decide what a deploy touches: when a component's inputs are unchanged there is no
# upload, image build, restart or Terraform run. Tests, docs and images never count as inputs.
IGNORED='(^|/)tests/|\.test\.ts$|\.test-support\.ts$|\.png$|\.md$'
SHIPPED='compose.yaml Dockerfile .dockerignore package.json package-lock.json tsconfig.json db chain
  shared server web deploy'
APP_INPUTS='Dockerfile .dockerignore package.json package-lock.json tsconfig.json db chain/protocol.ts
  chain/deploy chain/recovery shared server web deploy/runtime deploy/prepare-upgrade.ts
  deploy/start deploy/pool-broker/client.ts'
tree_hash() { # committed files (what is shipped to the host)
  git -C "$REPO" ls-tree -r HEAD -- "$@" | grep -vE "$IGNORED" | shasum -a 256 | cut -c1-16
}
work_hash() { # working-tree files (Terraform and local mode run from the checkout)
  (cd "$REPO" && git ls-files -z --cached --others --exclude-standard -- "$@" |
    xargs -0 shasum -a 256 2> /dev/null || true) | grep -vE "$IGNORED" | shasum -a 256 | cut -c1-16
}
record() {
  mkdir -p "$STATE/done"
  printf '%s\n' "$2" > "$STATE/done/$1"
}

# --- Host commands over SSM -----------------------------------------------------------------------

# Every host script runs as root under bash with strict mode, one deploy.sh command at a time.
define PRELUDE << 'EOF'
set -euo pipefail
exec 2>&1
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
W=/var/tmp/demousd-deploy
install -d -m 0700 "$W"
exec 9> "$W/.lock"
flock -w 10 9 || { echo 'Another deploy.sh command is running on the host.'; exit 75; }
if [ -f /etc/demousd/host.env ]; then set -a; . /etc/demousd/host.env; set +a; fi
EOF

ssm_send() { # ssm_send TIMEOUT COMMAND -> command ID
  local params id
  params=$(jq -nc --arg c "$2" --arg t "$1" '{commands: [$c], executionTimeout: [$t]}')
  id=$(aws ssm send-command --instance-ids "$INSTANCE" --document-name AWS-RunShellScript \
    --comment "deploy.sh $RUN_ID" --parameters "$params" --query Command.CommandId --output text) &&
    [[ -n $id ]] || die "SSM send-command failed"
  printf '%s\n' "$id"
}

# SSM bounds a running command by its executionTimeout, but holds an undelivered one for up to an
# hour while the agent is offline. Stop after 300 undelivered polls (about 10 minutes).
ssm_wait() { # ssm_wait ID [LABEL] -> prints host output, returns the host exit status
  local out status rc start=$SECONDS next=30 misses=0 undelivered=0
  [[ -n $1 ]] || return 1
  while :; do
    sleep 2
    out=$(aws ssm get-command-invocation --command-id "$1" --instance-id "$INSTANCE" \
      --output json 2> /dev/null) || {
      misses=$((misses + 1))
      ((misses < 60)) || die "lost track of SSM command $1"
      continue
    }
    misses=0
    status=$(jq -r .Status <<< "$out")
    case $status in
      Pending | Delayed)
        undelivered=$((undelivered + 1))
        ((undelivered < 300)) ||
          die "SSM never delivered command $1 to $INSTANCE: its SSM Agent is offline"
        continue
        ;;
      InProgress)
        if [[ -n ${2:-} ]] && ((SECONDS - start >= next)); then
          note "$2: still running on the host ($((SECONDS - start))s)"
          next=$((next + 30))
        fi
        continue
        ;;
    esac
    break
  done
  jq -r '.StandardOutputContent // empty' <<< "$out"
  jq -r '.StandardErrorContent // empty' <<< "$out" >&2
  rc=$(jq -r .ResponseCode <<< "$out")
  [[ $status == Success ]] && return 0
  ((rc > 0)) && return "$rc"
  note "SSM status $status"
  return 1
}

# remote TIMEOUT LABEL SCRIPT: run a host script. It is decoded to a file and run with stdin
# closed, so commands such as `docker compose run` cannot read the rest of the script.
remote() {
  local payload id
  payload=$(printf '%s\n%s\n' "$PRELUDE" "$3" | base64 | tr -d '\n')
  id=$(ssm_send "$1" "f=\$(mktemp) && echo $payload | base64 -d > \$f && bash \$f < /dev/null; rc=\$?; rm -f \$f; exit \$rc")
  ssm_wait "$id" "$2"
}

# ship NAME DIR: replace the host's /var/tmp/demousd-deploy/NAME with DIR's contents. SSM limits
# a command's size, so the archive goes as parallel base64 chunks and is checked by digest.
ship() {
  local name=$1 dir=$2 tmp sum ids=() i=0 id f
  tmp=$(mktemp -d "$TMPD/ship.XXXXXX")
  COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -czf "$tmp/a.tgz" -C "$dir" .
  sum=$(sha "$tmp/a.tgz")
  base64 < "$tmp/a.tgz" | tr -d '\n' > "$tmp/a.b64"
  split -b 24000 "$tmp/a.b64" "$tmp/part."
  remote 60 '' "rm -rf \"\$W/up-$name\" && install -d -m 0700 \"\$W/up-$name\"" > /dev/null ||
    die "could not prepare the upload of $name on the host"
  for f in "$tmp"/part.*; do
    id=$(ssm_send 120 "printf %s '$(cat "$f")' > /var/tmp/demousd-deploy/up-$name/$(printf %04d $i)")
    ids+=("$id")
    i=$((i + 1))
  done
  for id in "${ids[@]}"; do ssm_wait "$id" > /dev/null || die "upload of $name failed"; done
  remote 120 '' "$(vars name sum i)
cd \"\$W/up-$name\"
test \"\$(ls | wc -l)\" -eq \"\$i\"
cat \$(ls | sort) | base64 -d > \"\$W/$name.tgz\"
cd \"\$W\" && rm -rf \"\$W/up-$name\"
test \"\$(sha256sum \"\$W/$name.tgz\" | cut -d' ' -f1)\" = \"\$sum\"
rm -rf \"\$W/$name\" && install -d -m 0700 \"\$W/$name\"
tar --no-same-owner -xzf \"\$W/$name.tgz\" -C \"\$W/$name\" && rm -f \"\$W/$name.tgz\"" > /dev/null ||
    die "could not assemble $name on the host"
}

# --- Local chain tools ----------------------------------------------------------------------------

chain() { (cd "$REPO" && node --import tsx chain/deploy/cli.ts "$@"); }

# Every chain check rescans role grants from a trusted role checkpoint page, and the rescan must
# reach the finalized head within 16,000 blocks (about 2.5 hours on Moderato). Advance it before
# each use. A page this script produced is trusted by its digest; the first one scans from the
# token's creation.
checkpoint() {
  local dir=$STATE/checkpoint cfg=$RUN_DIR/first-run/preseed-config.json last through i try
  mkdir -p "$dir"
  for i in $(seq 1 200); do
    last=0
    [[ -s $dir/page.json ]] && last=$(jq -er .checkpoint.throughBlock "$dir/page.json")
    for try in 1 2 3 4; do
      if [[ -s $dir/page.json ]]; then
        DEMOUSD_ROLE_CHECKPOINT=$dir/page.json DEMOUSD_ROLE_CHECKPOINT_SHA256=$(sha "$dir/page.json") \
          chain checkpoint "$cfg" > "$dir/page.next" 2> "$dir/page.err" && break
      else
        chain checkpoint "$cfg" > "$dir/page.next" 2> "$dir/page.err" && break
      fi
      ((try < 4)) || die "role checkpoint failed: $(head -c 300 "$dir/page.err")"
      sleep 3
    done
    through=$(jq -er .checkpoint.throughBlock "$dir/page.next")
    mv "$dir/page.next" "$dir/page.json"
    ((through - last < 16000)) && break
  done
  CK_SHA=$(sha "$dir/page.json")
  note "role checkpoint through block $through"
}

# chain_retry OUT ARGS...: planner command with the fresh checkpoint, rerun while the finalized
# proposer routes fees elsewhere. Returns the planner's exit status (2 = not ready).
chain_retry() {
  local out=$1 rc i
  shift
  for i in $(seq 1 200); do
    rc=0
    DEMOUSD_ROLE_CHECKPOINT=$STATE/checkpoint/page.json DEMOUSD_ROLE_CHECKPOINT_SHA256=$CK_SHA \
      chain "$@" > "$out.next" 2> "$out.err" || rc=$?
    if ((rc != 0 && rc != 2)) && grep -qxE "$ROTATING" "$out.err"; then
      sleep 0.3
      continue
    fi
    mv "$out.next" "$out"
    ((rc == 0)) || head -c 400 "$out.err" >&2
    return "$rc"
  done
  die "no finalized block with the pinned fee route after 200 tries"
}

# The planner verifies the deployed controller against a local Vyper 0.4.3 build.
chain_tools() {
  [[ -d $REPO/node_modules ]] || (cd "$REPO" && npm ci --no-audit --no-fund)
  if ! "$REPO/.venv/bin/python" -I -B -c 'import vyper; assert vyper.__version__ == "0.4.3"' \
    2> /dev/null; then
    (cd "$REPO" && uv sync --frozen)
  fi
  (cd "$REPO/contracts" && ../.venv/bin/python -I -B build.py --verify > /dev/null 2>&1) ||
    (cd "$REPO/contracts" && ../.venv/bin/python -I -B build.py)
  git -C "$REPO" diff --quiet -- contracts || die "contracts/ differs from the commit after a build"
}

# --- Steps ----------------------------------------------------------------------------------------

inventory() {
  [[ -s $STATE/inventory.json ]] || step_infra
  INSTANCE=$(jq -er '.instance_ids[0]' "$STATE/inventory.json")
  [[ $(aws ssm describe-instance-information --filters "Key=InstanceIds,Values=$INSTANCE" \
    --query 'InstanceInformationList[0].PingStatus' --output text) == Online ]] ||
    die "SSM cannot reach $INSTANCE. Check that the instance is running."
}

# Terraform owns the host, ledger volume, Elastic IP, IAM and the security group. The run's
# reviewed inputs are reused unchanged; only public 443 is opened. Nothing is ever deleted here.
step_infra() {
  local tf=$REPO/infra/hosted-staging/terraform plan=$STATE/infra.tfplan rc=0 changes key plan_json
  key="$(work_hash infra/hosted-staging/terraform) $(sha "$RUN_DIR/staging.tfvars.json")"
  key+=" $(sha "$RUN_DIR/staging.tfbackend") https-open"
  if recorded infra "$key" && [[ -s $STATE/inventory.json && -s $STATE/host.env ]]; then
    note "Terraform inputs unchanged (./deploy.sh infra re-plans anyway)"
    return
  fi
  export TF_DATA_DIR=$STATE/tfdata TF_IN_AUTOMATION=1
  terraform -chdir="$tf" init -input=false -reconfigure -lockfile=readonly \
    -backend-config="$RUN_DIR/staging.tfbackend" > "$STATE/terraform-init.log" 2>&1 ||
    die "terraform init failed; see $STATE/terraform-init.log"
  terraform -chdir="$tf" plan -input=false -lock-timeout=120s -detailed-exitcode -out="$plan" \
    -var-file="$RUN_DIR/staging.tfvars.json" -var phase=active -var enable_https_ingress=true \
    -var "wallet_recovery=$RECOVERY_INPUT" -var enable_restore_host=false \
    > "$STATE/terraform-plan.log" 2>&1 || rc=$?
  case $rc in
    0) note "infrastructure already matches" ;;
    2)
      plan_json=$(terraform -chdir="$tf" show -json "$plan") || die "cannot read the saved plan"
      changes=$(jq -r '.resource_changes[]
        | select(.mode == "managed" and .change.actions != ["no-op"])
        | "\(.change.actions | join("/")) \(.address)"' <<< "$plan_json")
      printf '%s\n' "$changes" | sed 's/^/    /' >&2
      if grep -q delete <<< "$changes"; then
        die "the plan deletes or replaces resources; refusing. Review $STATE/terraform-plan.log"
      fi
      # Never recreate a missing cursor under a live signer, or replace the signer of a live DB.
      # Only an initial bootstrap that stopped after the key and table resumes, and only once live
      # state proves the authority was never used (deploy/recovery/resume).
      local created='' address active
      local first=' aws_kms_key.authority aws_dynamodb_table.authority'
      local rest=' aws_db_instance.authority aws_dynamodb_table_item.authority'
      for address in $first $rest; do
        if grep -Fxq "create $address[0]" <<< "$changes"; then created+=" $address"; fi
      done
      if [[ $created == "$rest" ]] && declare -F recovery_resume_bootstrap > /dev/null; then
        recovery_resume_bootstrap "$plan_json"
      elif [[ -n $created && $created != "$first$rest" ]]; then
        die "recovery storage requires reconciliation"
      fi
      # SES has one active receipt rule set per Region; the demo inbox never displaces another.
      # The mailbox lives in the run's own Region: no other Region's SES is ever called.
      if grep -Fxq 'create aws_ses_active_receipt_rule_set.inbox[0]' <<< "$changes"; then
        active=$(aws ses describe-active-receipt-rule-set --region "$AWS_REGION" --output json |
          jq -r '.Metadata.Name // empty') ||
          die "cannot read the active $AWS_REGION receipt rules"
        [[ -z $active || $active == "$RUN_ID-demo-inbox" ]] ||
          die "receipt rule set $active is active in $AWS_REGION; refusing to displace its mail"
      fi
      terraform -chdir="$tf" apply -input=false -lock-timeout=120s "$plan" \
        > "$STATE/terraform-apply.log" 2>&1 || die "apply failed; see $STATE/terraform-apply.log"
      ;;
    *) die "terraform plan failed; see $STATE/terraform-plan.log" ;;
  esac
  terraform -chdir="$tf" output -json inventory > "$STATE/inventory.json"
  terraform -chdir="$tf" output -raw host_env > "$STATE/host.env"
  record infra "$key"
}

define HOST_SCRIPT << 'EOF'
[ -z "$(swapon --noheadings --show)" ] || { echo 'Swap is on; refusing to load secrets here.'; exit 1; }
install -d -m 0755 /etc/demousd
install -m 0644 "$W/host/host.env" /etc/demousd/host.env
set -a; . /etc/demousd/host.env; set +a

# Ledger disk at /srv/demousd: mount it, or format it exactly once while it is new and blank.
if ! mountpoint -q /srv/demousd; then
  if grep -Eq '[[:space:]]/srv/demousd[[:space:]]' /etc/fstab; then
    mount /srv/demousd
  else
    serial=${EBS_VOLUME_ID/-/}
    dev=$(lsblk -dnpo NAME,SERIAL,TYPE | awk -v s="$serial" '$2 == s && $3 == "disk" {print $1}')
    [ -b "$dev" ] || { echo "No disk with serial $serial"; exit 1; }
    [ -z "$(wipefs --noheadings --output TYPE "$dev")" ] ||
      { echo "$dev has a filesystem but no /etc/fstab entry; refusing to format it."; exit 1; }
    mkfs.ext4 -q -L demousd-ledger "$dev"
    uuid=$(blkid -s UUID -o value "$dev")
    install -d -m 0700 /srv/demousd
    printf 'UUID=%s /srv/demousd ext4 defaults 0 2\n' "$uuid" >> /etc/fstab
    systemctl daemon-reload
    mount /srv/demousd
  fi
fi
install -d -m 0700 /srv/demousd/tls

EOF

define DOCKER_SCRIPT << 'EOF'
command -v docker > /dev/null || dnf -q -y install docker
plugin() {
  local dst=/usr/local/lib/docker/cli-plugins/docker-$1 tmp
  if [ -x "$dst" ] && echo "$3  $dst" | sha256sum -c --status; then return; fi
  tmp=$(mktemp)
  curl --proto =https -fsSL --max-time 120 "$2" -o "$tmp"
  echo "$3  $tmp" | sha256sum -c --status
  install -d -m 0755 /usr/local/lib/docker/cli-plugins
  install -m 0755 "$tmp" "$dst"
  rm -f "$tmp"
}
plugin compose "$COMPOSE_URL" "$COMPOSE_SHA256"
plugin buildx "$BUILDX_URL" "$BUILDX_SHA256"
systemctl enable --now docker > /dev/null

EOF

define APP_HOST_SCRIPT << 'EOF'
# Containers must never reach the instance role through metadata.
iptables -w 5 -C DOCKER-USER -d 169.254.169.254/32 -j REJECT 2> /dev/null ||
  iptables -w 5 -I DOCKER-USER 1 -d 169.254.169.254/32 -j REJECT

# The pool broker relay's own system user, and its socket directory: owned by the relay, open
# to group 1000 (the app container's UID 1000 process) only. tmpfiles recreates it at every boot
# before Docker starts, so the app's read-only bind always has its source.
id -u "$RELAY_USER" > /dev/null 2>&1 ||
  useradd --system --no-create-home --home-dir /nonexistent --shell /sbin/nologin "$RELAY_USER"
getent group 1000 > /dev/null || groupadd --gid 1000 demousd-app
printf 'd %s 0750 %s 1000 -\n' "$RELAY_DIR" "$RELAY_USER" > /etc/tmpfiles.d/demousd-pool-broker.conf
systemd-tmpfiles --create /etc/tmpfiles.d/demousd-pool-broker.conf
for image in postgres:18.7-trixie "$RELAY_IMAGE" caddy:2.10.2-alpine; do
  docker image inspect "$image" > /dev/null 2>&1 || docker pull -q "$image" > /dev/null
done
echo "Host ready: $(docker compose version --short), ledger at /srv/demousd."
EOF

step_host() {
  local key dir
  key="$HOST_VERSION $(sha "$STATE/host.env")"
  if recorded host "$key"; then return; fi
  dir=$(mktemp -d "$TMPD/host.XXXXXX")
  cp "$STATE/host.env" "$dir/host.env"
  ship host "$dir"
  remote 900 host "$(vars COMPOSE_URL COMPOSE_SHA256 BUILDX_URL BUILDX_SHA256 RELAY_USER RELAY_DIR \
    RELAY_IMAGE)
$HOST_SCRIPT
$DOCKER_SCRIPT
$APP_HOST_SCRIPT" || die "host preparation failed"
  record host "$key"
}

define SOURCE_SCRIPT << 'EOF'
test -f "$W/source/$required"
if [[ $required == deploy/compose ]]; then test -f "$W/source/compose.yaml"; fi
rm -rf /opt/demousd.next /opt/demousd.prev
cp -a "$W/source" /opt/demousd.next
chmod 0755 /opt/demousd.next
if [ -d /opt/demousd ]; then mv /opt/demousd /opt/demousd.prev; fi
mv /opt/demousd.next /opt/demousd
rm -rf "$W/source"
echo "Staged $(cat /opt/demousd/.deployed-revision) at /opt/demousd."
EOF

# Only what the images and host scripts use: the Docker build context (see .dockerignore), Compose
# files and deploy/. Skipped when the host already has the same files, whatever the commit.
step_source() {
  local dir tree required=deploy/compose paths=$SHIPPED
  if [[ ${1:-} == recovery ]]; then
    paths="$AUTHORITY_BUILD_INPUTS deploy/recovery"
    required=Dockerfile.recovery
  fi
  # shellcheck disable=SC2086 # word splitting of the fixed path list is intended
  tree=$(tree_hash $paths)
  if [[ $(remote 60 '' 'cat /opt/demousd/.deployed-tree 2> /dev/null || true') == "$tree" ]]; then
    note "host already has these files"
    return
  fi
  [[ -z $(git -C "$REPO" status --porcelain --untracked-files=no) ]] ||
    note "uncommitted changes are not deployed; shipping commit ${REV:0:12}"
  dir=$(mktemp -d "$TMPD/source.XXXXXX")
  # World-readable modes: the images copy them, and the app runs as UID 1000.
  (
    umask 022
    chmod 0755 "$dir"
    # shellcheck disable=SC2086
    git -C "$REPO" archive --format=tar HEAD -- $paths ':(exclude,glob)**/tests/**' \
      ':(exclude,glob)**/*.test.ts' ':(exclude,glob)**/*.test-support.ts' \
      ':(exclude,glob)**/*.png' ':(exclude,glob)**/*.md' | tar -xf - -C "$dir"
    printf '%s\n' "$REV" > "$dir/.deployed-revision"
    printf '%s\n' "$tree" > "$dir/.deployed-tree"
  )
  ship source "$dir"
  remote 300 source "$(vars required)
$SOURCE_SCRIPT" || die "staging the source failed"
}

define FIRST_RUN_SCRIPT << 'EOF'
cd /opt/demousd
install -d -m 0755 /etc/demousd/first-run
for f in preseed-config.json preflight.json page.json; do
  install -m 0444 "$W/first-run/$f" "/etc/demousd/first-run/$f.next"
  mv -f "/etc/demousd/first-run/$f.next" "/etc/demousd/first-run/$f"
done
install -m 0644 "$W/first-run/first-run.env" /etc/demousd/first-run.env
test -d /run/demousd || bash deploy/load-secrets

tag=$(sed -n 's/^FIRST_RUN_ID=//p' /etc/demousd/first-run.env)
if ! docker image inspect "demousd-first-run:$tag" > /dev/null 2>&1; then
  echo "Building the first-run image $tag."
  bash deploy/compose --first-run build > /var/log/demousd-first-run-build.log 2>&1 ||
    { tail -25 /var/log/demousd-first-run-build.log; exit 1; }
fi
if [ "$(docker inspect -f '{{.State.Health.Status}}' demousd-db-1 2> /dev/null)" != healthy ]; then
  if [ -e /srv/demousd/postgres ]; then
    bash deploy/compose --first-run database
  else
    bash deploy/compose --first-run initialize
  fi
fi

# deploy/compose --first-run passes no role checkpoint, and without one every phase's role scan
# refuses once the token is more than 16,000 blocks old. Run its own view with the checkpoint.
view=$(mktemp)
trap 'rm -f "$view"' EXIT
bash -c "$(sed -n '/^first_run_view() {$/,/^}$/p' deploy/compose)"$'\nfirst_run_view' > "$view"
ck=$(sha256sum /etc/demousd/first-run/page.json | cut -d' ' -f1)
phase() {
  env -i HOME=/root PATH="$PATH" docker --host unix:///var/run/docker.sock compose \
    --env-file /etc/demousd/first-run.env -f "$view" --project-directory /opt/demousd -p demousd \
    --profile first-run run --rm -T --no-deps --pull never -e "DEMOUSD_ROLE_CHECKPOINT_SHA256=$ck" \
    -v /etc/demousd/first-run/page.json:/run/deployment/page.json:ro "first-run-$1"
}

# Each phase resumes committed work. Only a pending issue (exit 2) and a chain refusal are rerun
# unchanged; anything else, including a timeout, stops for investigation (deploy/first-run).
run_phase() {
  local tries=0 rc out
  while :; do
    tries=$((tries + 1))
    rc=0
    out=$(phase "$1" 2>&1) || rc=$?
    printf '%s\n' "$out" | tail -3
    [ "$rc" = 0 ] && { LAST=$out; return 0; }
    if [ "$rc" = 2 ] && [ "$1" = issue ] && [ "$tries" -lt 12 ]; then
      echo 'Issue pending; rerunning unchanged in 20s.'
      sleep 20
      continue
    fi
    if [ "$rc" = 1 ] && grep -qx 'First run refused: chain' <<< "$out" && [ "$tries" -lt 10 ]; then
      sleep 5
      continue
    fi
    echo "First-run $1 stopped with exit $rc. Do not recreate the volume; investigate first."
    exit "$rc"
  done
}
run_phase prepare
run_phase issue
run_phase complete
printf 'SEED_PROOF %s\n' "$(printf '%s\n' "$LAST" | grep '^{' | tail -1)"
EOF

# One-time sponsor seed on the fresh ledger (deploy/first-run): prepare, issue, complete. The
# complete phase prints the seed proof that the manifest is built from.
step_first_run() {
  local cfg=$RUN_DIR/first-run/preseed-config.json pre=$RUN_DIR/first-run/preflight.json
  local dir out proof
  if [[ -s $STATE/public/moderato.json || -s $RUN_DIR/public/moderato.json ]]; then return; fi
  if [[ -s $STATE/seed-proof.json ]]; then return; fi
  if [[ -s $RUN_DIR/first-run/seed-proof.json ]]; then
    cp "$RUN_DIR/first-run/seed-proof.json" "$STATE/seed-proof.json"
    return
  fi
  [[ $(sha "$cfg") == $(jq -r .release.firstRunInputs.configSha256 "$RUN_DIR/run.json") &&
    $(sha "$pre") == $(jq -r .release.firstRunInputs.preflightSha256 "$RUN_DIR/run.json") ]] ||
    die "first-run handoff files differ from the digests in run.json"
  checkpoint
  dir=$(mktemp -d "$TMPD/first-run.XXXXXX")
  cp "$cfg" "$pre" "$STATE/checkpoint/page.json" "$dir/"
  {
    echo "FIRST_RUN_ID=$RUN_ID-${REV:0:12}"
    echo "FIRST_RUN_CONFIG_SHA256=$(sha "$cfg")"
    echo "FIRST_RUN_PREFLIGHT_SHA256=$(sha "$pre")"
    echo "ORIGIN=https://$DOMAIN"
    echo "RP_ID=$DOMAIN"
    echo "SEED_SPONSOR=$(jq -er .sponsor "$cfg")"
  } > "$dir/first-run.env"
  ship first-run "$dir"
  out=$(remote 7200 first-run "$FIRST_RUN_SCRIPT") || {
    printf '%s\n' "$out" >&2
    die "first run stopped; rerun ./deploy.sh once the cause is understood"
  }
  printf '%s\n' "$out" | grep -v '^SEED_PROOF ' | tail -8 >&2
  proof=$(printf '%s\n' "$out" | sed -n 's/^SEED_PROOF //p' | tail -1)
  jq -e '.seedUnits == "20000000" and (.depositId | type == "string") and
    (.sponsorMintHash | test("^0x[0-9a-f]{64}$"))' <<< "$proof" > /dev/null ||
    die "first run finished without a seed proof"
  umask 077
  printf '%s\n' "$proof" > "$STATE/seed-proof.json"
}

# The published manifest, from the seed proof (chain/bootstrap RUNBOOK, corporate contribution and
# publication). Built once; the app image pins its digest.
step_manifest() {
  local cfg=$RUN_DIR/first-run/preseed-config.json seed=$STATE/seed-proof.json w
  mkdir -p "$STATE/public"
  [[ -s $STATE/public/moderato.json ]] && return
  if [[ -s $RUN_DIR/public/moderato.json ]]; then
    jq -e '.ready == true and .schemaVersion == 1' "$RUN_DIR/public/moderato.json" > /dev/null ||
      die "$RUN_DIR/public/moderato.json is not a published manifest"
    cp "$RUN_DIR/public/moderato.json" "$STATE/public/moderato.json"
    return
  fi
  [[ -s $seed ]] || die "no seed proof; run ./deploy.sh first-run"
  chain_tools
  w=$(mktemp -d "$STATE/manifest.XXXXXX")
  jq -es --slurpfile p "$seed" 'select(length == 1 and ($p | length) == 1) | .[0]
    | select((.sponsor | ascii_downcase) == $p[0].sponsor)
    | . + ($p[0] | {depositId, seedUnits, sponsorMintHash})' "$cfg" > "$w/funded.cfg" ||
    die "seed proof does not match the pre-seed config"
  checkpoint
  chain_retry "$w/ready.json" preflight "$w/funded.cfg" || die "funded preflight is not ready"
  jq -e '.ready == true and .reasons == [] and .state.supply == "20000000" and
    .position.sponsorBalance == .state.supply' "$w/ready.json" > /dev/null ||
    die "funded preflight disagrees with the seed; see $w/ready.json"
  chain_retry "$w/candidate.json" manifest "$w/funded.cfg" || die "manifest planning failed"
  jq -e --slurpfile p "$seed" '.ready == true and .schemaVersion == 1 and
    .state.supply == $p[0].seedUnits and .sponsorSeed == {depositId: $p[0].depositId,
    ref: $p[0].ref, units: $p[0].seedUnits, mintHash: $p[0].sponsorMintHash}' \
    "$w/candidate.json" > /dev/null || die "manifest does not carry the seed; see $w/candidate.json"
  install -m 0444 "$w/candidate.json" "$STATE/public/moderato.json"
  note "manifest $(sha "$STATE/public/moderato.json")"
}

release_values() {
  MANIFEST=$STATE/public/moderato.json
  [[ -s $MANIFEST ]] || die "no manifest; run ./deploy.sh manifest"
  # The browser's build-time pin (web/deployment.ts); the service requires a 100000-unit fee cap.
  PROJECTION=$(jq -c '{chainId, decimals, token, controller, sponsor, explorer: .explorerBase,
    maxFeeUnits: "100000"}' "$MANIFEST")
  # The image tag is a hash of what goes into the image, so a commit that leaves the app's files
  # alone (docs, Terraform, tests, deploy.sh) builds and restarts nothing.
  # shellcheck disable=SC2086 # word splitting of the fixed path list is intended
  RELEASE_ID=$RUN_ID-app-$(printf '%s %s %s' "$(tree_hash $APP_INPUTS)" "$(sha "$MANIFEST")" \
    "$PROJECTION" | shasum -a 256 | cut -c1-12)
  MIGRATIONS=$(tree_hash db/index.ts db/migrations server/storage/migration.ts \
    server/storage/composition-schema.ts server/storage/verified-schema.ts \
    deploy/runtime/ledger.ts deploy/runtime/grants.sql)
}

define RELEASE_SCRIPT << 'EOF'
cd /opt/demousd
install -d -m 0755 /etc/demousd/public
for f in moderato.json setup.json; do
  install -m 0444 "$W/release/$f" "/etc/demousd/public/$f.next"
  mv -f "/etc/demousd/public/$f.next" "/etc/demousd/public/$f"
done
# Keep the role checkpoint line from an earlier start; the start step replaces it.
grep '^DEMOUSD_ROLE_CHECKPOINT_SHA256=' /etc/demousd/release.env 2> /dev/null >> "$W/release/release.env" || true
install -m 0644 "$W/release/release.env" /etc/demousd/release.env
tag=$(sed -n 's/^RELEASE_ID=//p' /etc/demousd/release.env)
if docker image inspect "demousd-app:$tag" > /dev/null 2>&1; then
  echo "App image $tag already built."
else
  echo "Building app image $tag."
  bash deploy/compose build app > /var/log/demousd-app-build.log 2>&1 ||
    { tail -25 /var/log/demousd-app-build.log; exit 1; }
fi
EOF

# Public release inputs and the app image, built only when its inputs change.
step_release() {
  local dir key
  release_values
  {
    echo "RELEASE_ID=$RELEASE_ID"
    echo "RP_ID=$DOMAIN"
    echo "ORIGIN=https://$DOMAIN"
    echo "MANIFEST_SHA256=$(sha "$MANIFEST")"
    echo "VITE_DEMOUSD_DEPLOYMENT='$PROJECTION'"
    jq -r '.release.policy | to_entries[] | "\(.key)=\(.value)"' "$RUN_DIR/run.json"
  } > "$STATE/release.env"
  key="$(sha "$STATE/release.env") $(sha "$MANIFEST") $(sha "$RUN_DIR/public/setup.json")"
  if recorded release "$key"; then
    note "app image $RELEASE_ID already built"
    return
  fi
  dir=$(mktemp -d "$TMPD/release.XXXXXX")
  cp "$MANIFEST" "$dir/moderato.json"
  cp "$RUN_DIR/public/setup.json" "$dir/setup.json"
  cp "$STATE/release.env" "$dir/release.env"
  ship release "$dir"
  remote 3600 release "$RELEASE_SCRIPT" || die "release build failed"
  record release "$key"
}

# Point-in-time copy of the ledger volume before a release with different migrations runs them.
ledger_snapshot() {
  local volume=$1 name="demousd-before-$RELEASE_ID-$MIGRATIONS" id snapshots tags
  snapshots=$(aws ec2 describe-snapshots --owner-ids self --max-items 2 --output json \
    --filters "Name=volume-id,Values=$volume" "Name=tag:RunId,Values=$RUN_ID" \
    "Name=tag:Name,Values=$name") || die "could not check ledger snapshots"
  id=$(jq -er '.Snapshots | if . == [] then "absent"
    elif type == "array" and length == 1 and (.[0].State | . == "pending" or . == "completed")
    then .[0].SnapshotId else error("ambiguous or unusable snapshot") end' <<< "$snapshots") ||
    die "could not identify a usable ledger snapshot"
  if [[ $id == absent ]]; then
    tags="ResourceType=snapshot,Tags=[{Key=RunId,Value=$RUN_ID},{Key=Name,Value=$name}]"
    id=$(aws ec2 create-snapshot --volume-id "$volume" \
      --description "demousd ledger before $RELEASE_ID" --tag-specifications "$tags" \
      --output json | jq -er \
      'select(.State == "pending" or .State == "completed") | .SnapshotId') ||
      die "could not snapshot the ledger volume $volume"
  fi
  [[ $id =~ ^snap-[a-f0-9]+$ ]] || die "invalid ledger snapshot ID"
  note "pre-upgrade ledger snapshot: $id"
}

define SCHEMA_STATUS_SCRIPT << 'EOF'
cd /opt/demousd
test "$EBS_VOLUME_ID" = "$volume"
bash deploy/volume live
test "$(sed -n 's/^RELEASE_ID=//p' /etc/demousd/release.env)" = "$RELEASE_ID"
install -m 0444 "$W/start/page.json" /etc/demousd/public/page.json.next
mv -f /etc/demousd/public/page.json.next /etc/demousd/public/page.json
sed -i '/^DEMOUSD_ROLE_CHECKPOINT_SHA256=/d' /etc/demousd/release.env
echo "DEMOUSD_ROLE_CHECKPOINT_SHA256=$CK_SHA" >> /etc/demousd/release.env
test -d /run/demousd || bash deploy/load-secrets

# After a reboot Docker starts only with the ledger verified and secrets reloaded.
dropin=/etc/systemd/system/docker.service.d/demousd.conf
cat > "$W/demousd.conf" << 'UNIT'
[Unit]
Wants=network-online.target
After=network-online.target
RequiresMountsFor=/srv/demousd

[Service]
EnvironmentFile=/etc/demousd/host.env
ExecStartPre=/bin/bash /opt/demousd/deploy/volume live
ExecStartPre=/bin/sh -ec 'test -d /run/demousd || exec bash /opt/demousd/deploy/load-secrets'
ExecStartPost=-/bin/sh -c 'iptables -w 5 -C DOCKER-USER -d 169.254.169.254/32 -j REJECT || iptables -w 5 -I DOCKER-USER 1 -d 169.254.169.254/32 -j REJECT'
UNIT
if ! cmp -s "$W/demousd.conf" "$dropin"; then
  install -d -m 0755 "$(dirname "$dropin")"
  install -m 0644 "$W/demousd.conf" "$dropin"
  systemctl daemon-reload
fi

dc() { bash deploy/recovery/wallet-compose "$@"; }
dc up -d --no-build --pull never --wait --wait-timeout 120 db

dc stop app
status=$(dc run --rm -T --no-deps --pull never --entrypoint timeout maintenance \
  60 node --import tsx deploy/prepare-upgrade.ts status)
case $status in
  current | pending) echo "Migration status: $status" ;;
  *) echo 'Unknown migration status; refusing.'; exit 1 ;;
esac
EOF

define START_SCRIPT << 'EOF'
cd /opt/demousd
test "$EBS_VOLUME_ID" = "$volume"
test "$(sed -n 's/^RELEASE_ID=//p' /etc/demousd/release.env)" = "$RELEASE_ID"
dc() { bash deploy/recovery/wallet-compose "$@"; }
case $status in
  pending)
    dc run --rm -T --no-deps --pull never --entrypoint timeout app \
      150 node --import tsx deploy/prepare-upgrade.ts apply
    ;;
  current) ;;
  *) exit 1 ;;
esac

# One ledger writer: the older app is stopped. Startup refuses a settlement cursor more
# than 120 s behind the chain, so scan forward first (2048 blocks per run; exit 2 = more to do).
catch_up() {
  local runs=0 fails=0 rc out
  while :; do
    runs=$((runs + 1))
    rc=0
    out=$(dc run --rm -T --no-deps --pull never maintenance 2>&1) || rc=$?
    printf '%s\n' "$out" | tail -1
    case $rc in
      0) return 0 ;;
      2) [ "$runs" -lt 400 ] && continue ;;
      *) fails=$((fails + 1)); [ "$fails" -lt 4 ] && { sleep 5; continue; } ;;
    esac
    echo 'Maintenance keeps refusing. Read-only startup check:'
    bash deploy/preflight || true
    return 1
  done
}

for attempt in 1 2 3; do
  catch_up
  if dc up -d --no-build --pull never --wait --wait-timeout 420 app proxy; then
    # The proxy's Caddyfile is a bind mount, so Compose cannot see it change.
    if [ "$(cat /etc/demousd/proxy.key 2> /dev/null || true)" != "$proxy_key" ]; then
      dc up -d --no-deps --no-build --pull never --force-recreate proxy
    fi
    echo "$app_key" > /etc/demousd/app.key
    echo "$proxy_key" > /etc/demousd/proxy.key
    echo "Serving $(sed -n 's/^RELEASE_ID=//p' /etc/demousd/release.env)."
    exit 0
  fi
  echo "The app did not become healthy (attempt $attempt). Read-only startup check:"
  bash deploy/preflight || true
  dc stop app
done
exit 1
EOF

# The app is current: only make sure the database runs and reload the proxy if its config changed.
define PROXY_SCRIPT << 'EOF'
cd /opt/demousd
dc() { bash deploy/recovery/wallet-compose "$@"; }
dc up -d --no-build --pull never --wait --wait-timeout 120 db
if [ "$(cat /etc/demousd/proxy.key 2> /dev/null || true)" != "$proxy_key" ]; then
  dc up -d --no-deps --no-build --pull never --force-recreate proxy
  echo "$proxy_key" > /etc/demousd/proxy.key
  echo 'Proxy reloaded with the new configuration.'
else
  dc up -d --no-deps --no-build --pull never proxy
fi
EOF

# Switch the app only when its image, environment, Compose definition or health changed; then a
# fresh role checkpoint, a caught-up ledger and the new app. Otherwise leave it running.
step_start() {
  local dir app_key proxy_key state current health volume status
  release_values
  [[ -s $STATE/release.env ]] || die "no release; run ./deploy.sh release"
  app_key="$RELEASE_ID $MIGRATIONS $(sha "$STATE/release.env" | cut -c1-16) $(tree_hash compose.yaml)"
  proxy_key=$(tree_hash compose.yaml deploy/proxy.conf)
  state=$(remote 60 '' "printf 'key=%s\n' \"\$(cat /etc/demousd/app.key 2> /dev/null || true)\"
printf 'health=%s\n' \"\$(docker inspect -f '{{.State.Health.Status}}' demousd-app-1 2> /dev/null || true)\"")
  current=$(sed -n 's/^key=//p' <<< "$state")
  health=$(sed -n 's/^health=//p' <<< "$state")
  if [[ ${FORCE:-} != 1 && $current == "$app_key" && $health == healthy ]]; then
    note "app unchanged ($RELEASE_ID); not restarting it"
    remote 300 proxy "$(vars proxy_key)
$PROXY_SCRIPT" || die "database or proxy update failed"
    return
  fi
  volume=$(jq -er '.ledger_volume_ids | select(length == 1) | .[0]' "$STATE/inventory.json")
  [[ $volume =~ ^vol-[a-f0-9]+$ ]] || die "original ledger volume unknown"
  checkpoint
  dir=$(mktemp -d "$TMPD/start.XXXXXX")
  cp "$STATE/checkpoint/page.json" "$dir/page.json"
  ship start "$dir"
  state=$(remote 420 'schema status' "$(vars CK_SHA volume RELEASE_ID)
$SCHEMA_STATUS_SCRIPT") || { printf '%s\n' "$state" >&2; die "could not probe the ledger"; }
  status=$(sed -n 's/^Migration status: //p' <<< "$state")
  case $status in
    pending) ledger_snapshot "$volume" ;;
    current)
      if [[ -n $current && $(cut -d' ' -f2 <<< "$current") != "$MIGRATIONS" ]]; then
        ledger_snapshot "$volume"
      fi
      ;;
    *) die "no verified ledger status; refusing startup" ;;
  esac
  remote 7200 start "$(vars status volume RELEASE_ID app_key proxy_key)
$START_SCRIPT" || die "the app did not start; the host output above names the refusing stage"
}

# The pool broker relay on the host, as a versioned package: the pinned node image's own root
# filesystem plus the relay's dependency-free sources, run by systemd as the relay user in that
# root, with only its socket directory writable. It is replaced and restarted only when the
# package, its public settings or its unit change. Then real-state checks: the socket and its
# pinned relay.json, their owners and modes, a status probe from inside the app container as
# UID 1000 (read-only at the broker), and that the app container cannot reach instance metadata.
define BROKER_SCRIPT << 'EOF'
cd /opt/demousd

# Nothing here is secret; the relay user must read its package.
umask 022
env=$W/broker/pool-broker.env
for pattern in 'POOL_BROKER_FUNCTION=[A-Za-z0-9_-]{1,64}' 'POOL_BROKER_VERSION=[1-9][0-9]{0,9}' \
  'POOL_BROKER_MANIFEST_SHA256=[a-f0-9]{64}' "POOL_BROKER_SOCKET=$RELAY_DIR/relay.sock" \
  'AWS_REGION=[a-z]{2}(-[a-z]+)+-[0-9]'; do
  [ "$(grep -cxE "$pattern" "$env")" = 1 ] || { echo "Relay settings lack $pattern"; exit 1; }
done
[ "$(grep -c . "$env")" = 5 ] || { echo 'Unexpected relay settings'; exit 1; }
value() { sed -n "s/^$1=//p" "$env"; }
[ "$(value POOL_BROKER_MANIFEST_SHA256)" = \
  "$(sha256sum /etc/demousd/public/moderato.json | cut -d' ' -f1)" ] ||
  { echo 'The broker pins another manifest than the serving release'; exit 1; }
uid=$(id -u "$RELAY_USER")
[ "$(stat -c '%u:%g %a' "$RELAY_DIR")" = "$uid:1000 750" ] ||
  { echo "$RELAY_DIR is not the relay's; run ./deploy.sh host"; exit 1; }

# The package: a version per node image and relay sources; older versions are pruned.
base=/usr/local/lib/demousd-pool-relay
files='deploy/pool-broker/relay.ts deploy/pool-broker/client.ts server/pool-funding/aws.ts
  server/pool-funding/capability.ts server/pool-funding/contract.ts'
docker image inspect "$RELAY_IMAGE" > /dev/null 2>&1 || docker pull -q "$RELAY_IMAGE" > /dev/null
version=$({ docker image inspect -f '{{.Id}}' "$RELAY_IMAGE"; sha256sum $files; } |
  sha256sum | cut -c1-16)
pkg=$base/$version
if [ ! -f "$pkg/complete" ]; then
  rm -rf "$pkg.next"
  install -d -m 0755 "$base" "$pkg.next/root"
  cid=$(docker create --pull never "$RELAY_IMAGE" true)
  docker export "$cid" | tar -x -C "$pkg.next/root"
  docker rm "$cid" > /dev/null
  find "$pkg.next/root" -xdev -type f -perm /6000 -exec chmod ug-s {} +
  for f in $files; do install -D -m 0644 "$f" "$pkg.next/root/opt/relay/$f"; done
  printf '{"private":true,"type":"module"}\n' > "$pkg.next/root/opt/relay/package.json"
  install -d -m 0755 "$pkg.next/root$RELAY_DIR"
  touch "$pkg.next/root/etc/resolv.conf" "$pkg.next/root/etc/hosts"

  # The relay must load natively in its own root as its own user, without starting.
  systemd-run --quiet --wait --pipe --collect -p RootDirectory="$pkg.next/root" \
    -p MountAPIVFS=yes -p User="$uid" -p Group=1000 -p NoNewPrivileges=yes \
    /usr/local/bin/node --disable-warning=ExperimentalWarning --input-type=module \
    -e "await import('/opt/relay/deploy/pool-broker/relay.ts')" ||
    { echo 'The relay package does not load'; exit 1; }
  touch "$pkg.next/complete"
  mv "$pkg.next" "$pkg"
fi
previous=$(readlink "$base/current" 2> /dev/null || true)
ln -sfn "$pkg" "$base/current.next" && mv -T "$base/current.next" "$base/current"
for old in "$base"/*; do
  [ -L "$old" ] || [ "$old" = "$pkg" ] || [ "$old" = "$previous" ] || rm -rf "$old"
done

install -m 0644 "$env" /etc/demousd/pool-broker.env.next
mv -f /etc/demousd/pool-broker.env.next /etc/demousd/pool-broker.env
unit=/etc/systemd/system/demousd-pool-relay.service
cat > "$W/demousd-pool-relay.service" << UNIT
[Unit]
Description=demousd pool broker relay (app socket to the pinned broker version)
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=$uid
Group=1000
EnvironmentFile=/etc/demousd/pool-broker.env
# Mount the immutable package directly: AL2023 rejects the current symlink here.
RootDirectory=$pkg/root
MountAPIVFS=yes
BindReadOnlyPaths=/etc/resolv.conf /etc/hosts
BindPaths=$RELAY_DIR
ReadWritePaths=$RELAY_DIR
WorkingDirectory=/opt/relay
ExecStart=/usr/local/bin/node --disable-warning=ExperimentalWarning \
  /opt/relay/deploy/pool-broker/relay.ts
Restart=always
RestartSec=2
UMask=0077
NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
PrivateTmp=yes
PrivateDevices=yes
ProtectSystem=strict
ProtectHome=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
MemoryMax=128M
TasksMax=32
CPUQuota=25%
LimitCORE=0

[Install]
WantedBy=multi-user.target
UNIT
if ! cmp -s "$W/demousd-pool-relay.service" "$unit"; then
  install -m 0644 "$W/demousd-pool-relay.service" "$unit"
  systemctl daemon-reload
fi
systemctl enable demousd-pool-relay.service > /dev/null 2>&1
key="$version $(sha256sum "$unit" /etc/demousd/pool-broker.env | cut -d' ' -f1 | tr '\n' ' ')"
if [ "$(cat /etc/demousd/pool-relay.key 2> /dev/null || true)" != "$key" ] ||
  ! systemctl is-active --quiet demousd-pool-relay.service; then
  systemctl restart demousd-pool-relay.service
  echo "Relay package $version started."
fi

# Real state: the socket and its pin, written by the running relay for these exact settings.
pin=$(printf '{"function":"%s","version":"%s","region":"%s","manifestSha256":"%s"}' \
  "$(value POOL_BROKER_FUNCTION)" "$(value POOL_BROKER_VERSION)" "$(value AWS_REGION)" \
  "$(value POOL_BROKER_MANIFEST_SHA256)")
for i in $(seq 1 30); do
  [ -S "$RELAY_DIR/relay.sock" ] && [ "$(cat "$RELAY_DIR/relay.json" 2> /dev/null)" = "$pin" ] &&
    break
  sleep 1
done
[ "$(cat "$RELAY_DIR/relay.json" 2> /dev/null)" = "$pin" ] ||
  { journalctl -u demousd-pool-relay.service -n 20 --no-pager; echo 'Relay not ready'; exit 1; }
[ "$(stat -c '%u:%g %a' "$RELAY_DIR/relay.sock" "$RELAY_DIR/relay.json" | tr '\n' ' ')" = \
  "$uid:1000 660 $uid:1000 640 " ] || { echo 'Unexpected relay file owner or mode'; exit 1; }
echo "$key" > /etc/demousd/pool-relay.key

app=$(docker ps -q --filter name=^demousd-app-1$ --filter health=healthy)
[ -n "$app" ] || { echo 'The app is not running; run ./deploy.sh start first'; exit 1; }
probe=$(cat << 'JS'
const net = await import('node:net')
const s = net.createConnection('/run/pool-broker/relay.sock', () =>
  s.write(JSON.stringify({ requestId: '00000000-0000-4000-8000-000000000000', action: 'status' })
    + '\n'))
let text = ''
s.setEncoding('utf8')
s.setTimeout(45000, () => s.destroy(new Error('timeout')))
s.on('data', (chunk) => (text += chunk))
s.on('end', () => {
  const r = JSON.parse(text)
  console.log([r.requestId, r.outcome, r.stage].join(' '))
})
s.on('error', (e) => {
  console.error(e.code ?? e.message)
  process.exitCode = 1
})
JS
)
got=$(docker exec --user 1000:1000 "$app" node --input-type=module -e "$probe") ||
  { echo 'The app cannot reach the relay'; exit 1; }
[ "$got" = '00000000-0000-4000-8000-000000000000 refused absent' ] ||
  { echo "Unexpected relay probe: $got"; exit 1; }
imds="fetch('http://169.254.169.254/latest/api/token', { method: 'PUT',
  headers: { 'x-aws-ec2-metadata-token-ttl-seconds': '60' }, signal: AbortSignal.timeout(3000) })
  .then(() => process.exit(3), () => process.exit(0))"
docker exec --user 1000:1000 "$app" node -e "$imds" ||
  { echo 'The app container reaches instance metadata'; exit 1; }
echo "Pool broker relay serving $(value POOL_BROKER_FUNCTION):$(value POOL_BROKER_VERSION)."
EOF

# The recovery outflow lane's chain setup (chain/deploy/outflow.ts). Once: the TIP-403 blocklist
# administered by C, the compound policy that checks only senders against it, and demoUSD bound to
# it, signed in KMS by the token admin through its own signing role, assumed only for that and
# only while demoUSD is unbound. Each setup transaction is persisted in $RUN_DIR/outflow before it
# is sent, so a rerun resumes. Every deploy: verify that structure and C's fee float.
outflow() { (cd "$REPO" && node --import tsx chain/deploy/outflow.ts "$@"); }

step_outflow() {
  local binding=$RUN_DIR/kms-bootstrap/admin.binding.json journal=$RUN_DIR/outflow
  local out rc=0 role arn creds
  [[ ${RECOVERY_EXPECTED_SIGNER:-} =~ ^0x04[0-9a-fA-F]{128}$ ]] ||
    die "set RECOVERY_EXPECTED_SIGNER to C's pinned SEC1 public key"
  release_values
  out=$(outflow verify "$MANIFEST" "$RECOVERY_EXPECTED_SIGNER") || rc=$?
  if [[ $rc == 3 ]]; then
    role=$(jq -er .roleArn "$binding") && arn=$(jq -er .keyArn "$binding") ||
      die "no token admin key binding at $binding"
    [[ $role == *":role/demousd-bootstrap/$RUN_ID-admin-sign" ]] ||
      die "unexpected admin signing role"
    creds=$(aws sts assume-role --role-arn "$role" --role-session-name demousd-outflow-bind \
      --duration-seconds 900 --query Credentials --output json) ||
      die "could not assume the token admin signing role"
    mkdir -p "$journal"
    AWS_ACCESS_KEY_ID=$(jq -er .AccessKeyId <<< "$creds") \
      AWS_SECRET_ACCESS_KEY=$(jq -er .SecretAccessKey <<< "$creds") \
      AWS_SESSION_TOKEN=$(jq -er .SessionToken <<< "$creds") \
      outflow bind "$MANIFEST" "$RECOVERY_EXPECTED_SIGNER" "$arn" "$journal" ||
      die "outflow binding stopped; rerun ./deploy.sh outflow once the cause is understood"
    rc=0
    out=$(outflow verify "$MANIFEST" "$RECOVERY_EXPECTED_SIGNER") || rc=$?
  fi
  [[ $rc == 0 ]] && jq -e '.blocklist | test("^[0-9]+$")' <<< "$out" > /dev/null ||
    die "outflow check failed: $out"
  printf '%s\n' "$out" > "$STATE/outflow.json"
  note "outflow $out"
}

# The Fee AMM pool broker: deploy/pool-broker/apply derives its private inputs from the run's
# own Terraform files and inventory, and runs only when they, the manifest or the broker's files
# change (./deploy.sh broker always reapplies). The host relay is checked on every deploy.
step_broker() {
  local key dir out
  release_values
  key="$(work_hash infra/hosted-staging/pool-broker deploy/pool-broker server/pool-funding \
    package.json package-lock.json) $(sha "$MANIFEST") $(sha "$RUN_DIR/staging.tfvars.json")"
  key+=" $(sha "$RUN_DIR/staging.tfbackend") $(sha "$STATE/inventory.json")"
  if recorded broker "$key" && [[ -s $STATE/pool-broker/pool-broker.env ]]; then
    note "broker inputs unchanged (./deploy.sh broker reapplies anyway)"
  else
    bash "$REPO/deploy/pool-broker/apply" "$RUN_DIR" "$STATE/pool-broker" "$MANIFEST" \
      "$STATE/inventory.json" >&2 || die "pool broker apply failed; see $STATE/pool-broker"
    record broker "$key"
  fi
  dir=$(mktemp -d "$TMPD/broker.XXXXXX")
  {
    cat "$STATE/pool-broker/pool-broker.env"
    echo "POOL_BROKER_SOCKET=$RELAY_DIR/relay.sock"
  } > "$dir/pool-broker.env"
  out=$(sed -n 's/^POOL_BROKER_MANIFEST_SHA256=//p' "$dir/pool-broker.env")
  [[ $out == "$(sha "$MANIFEST")" ]] ||
    die "the broker was published for another manifest; run ./deploy.sh broker"
  ship broker "$dir"
  out=$(remote 600 broker "$(vars RELAY_USER RELAY_DIR RELAY_IMAGE)
$BROKER_SCRIPT") || {
    printf '%s\n' "$out" >&2
    die "the pool broker relay is not serving; the host output above names the check"
  }
  printf '%s\n' "$out" | tail -3 >&2
}

# Public checks from this machine: DNS, trusted TLS and the app's readiness through the proxy.
step_verify() {
  local ip got code i
  ip=$(jq -er '.rp_public_ips[0]' "$STATE/inventory.json")
  got=$(dig +short A "$DOMAIN" @1.1.1.1 | tail -1)
  [[ $got == "$ip" ]] ||
    die "$DOMAIN resolves to '${got:-nothing}'. Set its A record to $ip (TTL 300), then rerun."
  for i in $(seq 1 30); do
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "https://$DOMAIN/health/ready" \
      2> /dev/null || true)
    [[ $code == 2?? ]] && break
    ((i == 1)) && note "waiting for the certificate and readiness"
    sleep 10
  done
  [[ $code == 2?? ]] || die "https://$DOMAIN/health/ready answered '${code:-no response}'"
  say "Live: https://$DOMAIN (commit ${REV:0:12})"
  note "end-to-end payment check: ./deploy.sh journey"
}

# Two fresh passkey wallets deposit, send and redeem through the public wallet, checked against the
# chain and the operator balance sheet (tools/hosted-journey/run.ts). Not part of a deploy: it moves
# real testnet tokens and takes a few minutes. Each run gets new wallets and its own journal.
step_journey() {
  local build dir rc=0
  release_values
  build=$(remote 60 '' 'cat /opt/demousd/.deployed-revision 2> /dev/null || true')
  [[ $build =~ ^[0-9a-f]{40}$ ]] || die "nothing deployed yet; run ./deploy.sh first"
  mkdir -p "$STATE/journeys"
  dir=$STATE/journeys/$(date -u +%Y%m%dT%H%M%SZ)
  mkdir -m 0700 "$dir"
  (cd "$REPO" && PLAYWRIGHT_BROWSERS_PATH=0 ./node_modules/.bin/playwright install chromium \
    > /dev/null) || die "could not install Playwright Chromium"
  (cd "$REPO" && env -i PATH="$PATH" HOME="$HOME" PLAYWRIGHT_BROWSERS_PATH=0 \
    MANIFEST_PATH="$MANIFEST" JOURNEY_RUN_DIR="$dir" \
    JOURNEY_BUILD="$build" node --import tsx tools/hosted-journey/run.ts) || rc=$?
  jq -r --arg x "https://explore.testnet.tempo.xyz/tx/" \
    'select(.event == "wallet-receipt") | "    \(.kind): \($x)\(.hash)"' \
    "$dir/journey.jsonl" 2> /dev/null >&2 || true
  ((rc == 0)) || die "journey incomplete; journal at $dir/journey.jsonl"
  say "Journey passed (journal $dir/journey.jsonl)"
}

# --- Local mode -----------------------------------------------------------------------------------

# The same app on this Mac, live on Tempo Moderato with the committed local deployment
# (chain/manifests/moderato.json). The standalone server (server/main/index.ts) serves the API,
# workers and the built wallet at http://localhost:3000 (passkey RP `localhost`). Its ledger is the
# existing PostgreSQL container that holds that deployment's seed; a fresh database cannot serve it.
# Keys and credentials stay in their private files and are passed only in the server's environment.
LOCAL_DIR=${LOCAL_DIR:-$HOME/private-demousd-runtime}
LOCAL_ISSUER_KEY=${LOCAL_ISSUER_KEY:-$HOME/demousd-issuer/key}
LOCAL_SPONSOR_KEY=${LOCAL_SPONSOR_KEY:-$HOME/demousd-sponsor/key}
LOCAL_DB=demousd-moderato-local
LOCAL_VOLUME=demousd-moderato-ledger
LOCAL_ORIGIN=http://localhost:3000
# Sponsor and issuer policy reviewed for the local deployment.
LOCAL_POLICY='SPONSOR_GAS_LIMIT=3000000 SPONSOR_FEE_PER_GAS_LIMIT=2400000002
  SPONSOR_PRIORITY_LIMIT=1000000000 SPONSOR_WALLET_DAY_UNITS=500000 ISSUER_MINIMUM_UNITS=5000000'

local_stop() {
  local pid cmd i
  pid=$(lsof -nP -t -iTCP:3000 -sTCP:LISTEN 2> /dev/null | head -1 || true)
  [[ -n $pid ]] || return 0
  cmd=$(ps -p "$pid" -o command=)
  [[ $cmd == *server/main/index.ts* ]] || die "port 3000 is held by another program: $cmd"
  note "stopping the local wallet (pid $pid, $(lsof -a -p "$pid" -d cwd -Fn | sed -n 's/^n//p'))"
  kill -TERM "$pid"
  for i in $(seq 1 45); do
    kill -0 "$pid" 2> /dev/null || return 0
    sleep 1
  done
  die "pid $pid did not stop within 45s; it may still be draining"
}

local_db() {
  local i
  docker info > /dev/null 2>&1 || die "Docker is not running"
  case $(docker inspect -f '{{.State.Status}}' "$LOCAL_DB" 2> /dev/null || true) in
    running) ;;
    '')
      docker volume inspect "$LOCAL_VOLUME" > /dev/null 2>&1 ||
        die "no ledger volume $LOCAL_VOLUME. The committed deployment's seed lives only there."
      POSTGRES_PASSWORD=$(cat "$LOCAL_DIR/dbpw") docker run -d --name "$LOCAL_DB" \
        --restart unless-stopped -p 127.0.0.1::5432 -e POSTGRES_PASSWORD \
        -v "$LOCAL_VOLUME:/var/lib/postgresql" postgres:18.7-trixie > /dev/null
      ;;
    *) docker start "$LOCAL_DB" > /dev/null ;;
  esac
  for i in $(seq 1 30); do
    docker exec "$LOCAL_DB" pg_isready -q -U postgres && return 0
    sleep 1
  done
  die "local PostgreSQL did not become ready"
}

local_ready() {
  [[ $(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "$LOCAL_ORIGIN/health/ready" ||
    true) == 2?? ]]
}

# ./deploy.sh local [restart|stop]. Rebuilds the wallet only when web/ changed (the server reads
# web/dist per request, so no restart) and restarts the server only when its code changed, it runs
# from another checkout or it is not ready. Uses the working tree, uncommitted edits included.
local_mode() {
  local f pin port pid code i web_key server_key
  for f in docker node curl jq lsof git; do command -v "$f" > /dev/null || die "missing $f"; done
  case ${1:-start} in
    stop)
      local_stop
      say "Local wallet stopped (PostgreSQL keeps running)"
      return
      ;;
    start | restart) ;;
    *) die "usage: ./deploy.sh local [restart | stop]" ;;
  esac
  for f in "$LOCAL_ISSUER_KEY" "$LOCAL_SPONSOR_KEY" "$LOCAL_DIR/dbpw" "$LOCAL_DIR/operator"; do
    [[ -s $f ]] || die "missing $f"
  done
  [[ -d $REPO/node_modules ]] || (cd "$REPO" && npm ci --no-audit --no-fund)

  say "database"
  local_db
  port=$(docker port "$LOCAL_DB" 5432/tcp | head -1 | cut -d: -f2)
  pin=$(jq -c '{chainId, decimals, token, controller, sponsor, explorer: .explorerBase,
    maxFeeUnits: "100000"}' "$REPO/chain/manifests/moderato.json")
  web_key="$(work_hash web) $pin"
  # The server also imports browser modules (web/*.ts) for its reference checks.
  server_key="$(work_hash package.json package-lock.json server shared db chain deploy/runtime \
    ':(glob)web/**/*.ts') $port"

  say "web"
  if [[ -f $REPO/web/dist/index.html && $(cat "$LOCAL_DIR/web.key" 2> /dev/null) == "$web_key" ]]; then
    note "wallet files unchanged"
  else
    (cd "$REPO" && VITE_DEMOUSD_DEPLOYMENT=$pin ./node_modules/.bin/vite build web \
      --outDir "$LOCAL_DIR/web-dist" --emptyOutDir > "$LOCAL_DIR/web-build.log" 2>&1) ||
      die "web build failed; see $LOCAL_DIR/web-build.log"
    rm -rf "$REPO/web/dist"
    mv "$LOCAL_DIR/web-dist" "$REPO/web/dist"
    printf '%s\n' "$web_key" > "$LOCAL_DIR/web.key"
    note "wallet rebuilt"
  fi

  say "server"
  pid=$(lsof -nP -t -iTCP:3000 -sTCP:LISTEN 2> /dev/null | head -1 || true)
  if [[ ${1:-start} == start && -n $pid &&
    $(lsof -a -p "$pid" -d cwd -Fn 2> /dev/null | sed -n 's/^n//p') == "$REPO" &&
    $(cat "$LOCAL_DIR/server.key" 2> /dev/null) == "$server_key" ]] && local_ready; then
    say "Local wallet unchanged and serving: $LOCAL_ORIGIN (pid $pid)"
    return
  fi
  local_stop
  rm -f "$LOCAL_DIR/server.key"
  (
    cd "$REPO"
    DATABASE_URL="postgres://postgres:$(cat "$LOCAL_DIR/dbpw")@127.0.0.1:$port/postgres"
    ISSUER_PRIVATE_KEY=$(cat "$LOCAL_ISSUER_KEY")
    SPONSOR_PRIVATE_KEY=$(cat "$LOCAL_SPONSOR_KEY")
    ADMIN_CREDENTIAL=$(cat "$LOCAL_DIR/operator")
    export DATABASE_URL ISSUER_PRIVATE_KEY SPONSOR_PRIVATE_KEY ADMIN_CREDENTIAL
    export APP_ORIGIN=$LOCAL_ORIGIN HOST=127.0.0.1 PORT=3000
    export MANIFEST_PATH=$REPO/chain/manifests/moderato.json
    # shellcheck disable=SC2086 # word splitting of the fixed policy list is intended
    export $LOCAL_POLICY
    nohup node --import tsx server/main/index.ts > "$LOCAL_DIR/app.log" 2>&1 < /dev/null &
    echo $! > "$LOCAL_DIR/pid"
  )
  pid=$(cat "$LOCAL_DIR/pid")
  for i in $(seq 1 90); do
    local_ready && break
    kill -0 "$pid" 2> /dev/null || {
      tail -20 "$LOCAL_DIR/app.log" >&2
      die "the local server exited during startup"
    }
    sleep 2
  done
  local_ready || die "not ready after 3 minutes; see $LOCAL_DIR/app.log"
  printf '%s\n' "$server_key" > "$LOCAL_DIR/server.key"
  say "Local wallet: $LOCAL_ORIGIN (pid $pid, log $LOCAL_DIR/app.log)"
  note "operator login uses the credential in $LOCAL_DIR/operator"
}

# --- Main -----------------------------------------------------------------------------------------

STEPS='infra host source first-run manifest release start broker verify'

status() {
  local s
  for s in $STEPS; do
    if [[ -f $STATE/done/$s ]]; then printf '%-10s recorded\n' "$s"; else printf '%-10s -\n' "$s"; fi
  done
  [[ -s $STATE/seed-proof.json ]] && echo 'seed proof: saved'
  [[ -s $STATE/public/moderato.json ]] && echo "manifest:   $(sha "$STATE/public/moderato.json")"
  return 0
}

main() {
  local want=${1:-all} s
  case $want in
    status)
      status
      return
      ;;
    local)
      local_mode "${2:-start}"
      return
      ;;
    journey) ;;
    all | recovery | outflow | recovery-key | recovery-db | inbox | recovery-input) ;;
    infra | host | source | first-run | manifest | release | start | broker | verify) FORCE=1 ;;
    *) die "usage: ./deploy.sh [status | local [restart|stop] | journey | $(tr ' ' '|' <<< "$STEPS")]" ;;
  esac
  for s in aws terraform jq git node npm uv curl dig shasum; do
    command -v "$s" > /dev/null || die "missing $s"
  done
  [[ -s $RUN_DIR/run.json ]] || die "no run directory at $RUN_DIR (set RUN_DIR)"
  [[ $(aws sts get-caller-identity --query Account --output text 2> /dev/null) == "$ACCOUNT_ID" ]] ||
    die "AWS profile '$AWS_PROFILE' is not logged in to $ACCOUNT_ID. Run: aws sso login --profile $AWS_PROFILE"
  [[ -d $REPO/node_modules ]] || (cd "$REPO" && npm ci --no-audit --no-fund)
  unset DEMOUSD_ROLE_CHECKPOINT DEMOUSD_ROLE_CHECKPOINT_SHA256
  umask 077
  mkdir -p "$STATE"
  mkdir "$STATE/lock" 2> /dev/null || die "another ./deploy.sh is running (or remove $STATE/lock)"
  TMPD=$(mktemp -d)
  trap 'rm -rf "$TMPD"; rmdir "$STATE/lock" 2> /dev/null || true' EXIT
  REV=$(git -C "$REPO" rev-parse HEAD)

  RECOVERY_INPUT=$(jq -c '.wallet_recovery // null' "$RUN_DIR/staging.tfvars.json")
  [[ -n $RECOVERY_INPUT ]] || die "missing Terraform inputs"
  if [[ $RECOVERY_INPUT != null ]]; then
    # The authority consumes public source only. No first-run, ledger or app release handoff.
    source "$REPO/deploy/recovery/operator"
    STEPS='infra host source first-run manifest release start outflow recovery broker verify'
    case $want in
      all | infra | recovery)
        if ! recovery_ses "$want"; then
          withdraw_current_route
          die 'SES preflight refused this rollout'
        fi
        ;;
    esac
  elif [[ $want == recovery* || $want == inbox ]]; then
    die "configure wallet_recovery in staging.tfvars.json first"
  fi
  case $want in
    journey)
      say "journey"
      inventory
      step_journey
      return
      ;;
    recovery-key | recovery-db)
      [[ -s $STATE/inventory.json ]] || die 'run ./deploy.sh infra first'
      inventory
      recovery_coordinates
      "step_${want//-/_}"
      return
      ;;
    recovery) [[ -s $STATE/inventory.json ]] || die 'run ./deploy.sh infra first' ;;
    inbox)
      [[ -s $STATE/inventory.json ]] || die 'run ./deploy.sh infra first'
      step_inbox
      return
      ;;
    recovery-input)
      [[ -s $STATE/inventory.json ]] || die 'run ./deploy.sh infra first'
      step_recovery_input "${2:-}"
      return
      ;;
  esac

  for s in $STEPS; do
    [[ $want == all || $want == "$s" ]] || continue
    say "$s"
    [[ $s == infra ]] || inventory
    "step_${s//-/_}"
  done
}

main "$@"
