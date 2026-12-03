#!/usr/bin/env bash
# Install the PostgreSQL project's prebuilt 18.7 package (no cluster, no service), then link its
# tools and pinned Compose into a NEW private prefix. Ubuntu 22.04 x86-64; apt steps use sudo.
set -euo pipefail
umask 077
source "$(dirname "$0")/phase.sh"
prefix=${1:?usage: bash tools/ci/provision-linux.sh /absolute/new/prefix}
[[ $# == 1 && $prefix == /* && $(uname -sm) == 'Linux x86_64' ]]
[[ $(. /etc/os-release && echo "$ID-$VERSION_CODENAME") == ubuntu-jammy ]]
mkdir -m 700 "$prefix"
mkdir "$prefix/bin"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
fetch() { curl --proto '=https' --tlsv1.2 --fail --location --max-time 120 -O "$1"; }
aptget() { sudo env DEBIAN_FRONTEND=noninteractive apt-get "$@"; }

# Accept only the PostgreSQL Debian Repository signing key (one primary, no other key material).
phase pgdg-key fetch https://www.postgresql.org/media/keys/ACCC4CF8.asc
mkdir -m 700 gnupg
fingerprints=$(GNUPGHOME="$work/gnupg" gpg --show-keys --with-colons ACCC4CF8.asc |
  awk -F: '$1 == "fpr" {print $10}')
[[ $fingerprints == B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8 ]]
keyring=/usr/share/keyrings/demousd-pgdg.asc
echo "deb [signed-by=$keyring] https://apt.postgresql.org/pub/repos/apt jammy-pgdg main" >pgdg.list

# apt's unprivileged fetcher must read both files.
sudo install -m 644 ACCC4CF8.asc "$keyring"
sudo install -m 644 pgdg.list /etc/apt/sources.list.d/pgdg.list
phase apt-update aptget update -qq

# Never create or start a system cluster; the gate runs its own private postmaster.
phase pg-common aptget install -y --no-install-recommends postgresql-common
sudo sed -ri 's/^#?[[:space:]]*create_main_cluster[[:space:]]*=.*$/create_main_cluster = false/' \
  /etc/postgresql-common/createcluster.conf
grep -qx 'create_main_cluster = false' /etc/postgresql-common/createcluster.conf

version=$(apt-cache madison postgresql-18 | awk '$3 ~ /^18\.7-/ {print $3; exit}')
[[ -n $version ]]
phase pg-install aptget install -y --no-install-recommends \
  "postgresql-18=$version" "postgresql-client-18=$version"
[[ -z $(ls -A /etc/postgresql/18 2>/dev/null) ]]

# Same layout the source build produced: every PostgreSQL tool under $prefix/bin.
for tool in /usr/lib/postgresql/18/bin/*; do
  ln -s "$tool" "$prefix/bin/"
done
"$prefix/bin/postgres" --version

compose=docker-compose-linux-x86_64
base=https://github.com/docker/compose/releases/download/v2.40.3
phase compose-download fetch "$base/$compose"
phase compose-checksum-download fetch "$base/$compose.sha256"
sha256sum --check "$compose.sha256"
install -m 700 "$compose" "$prefix/bin/docker-compose"
"$prefix/bin/docker-compose" version
