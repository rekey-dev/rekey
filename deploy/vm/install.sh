#!/usr/bin/env bash
# Installs Rekey on one Ubuntu server: Docker, the repository, generated
# secrets, and the production stack behind Traefik with Let's Encrypt.
#
#   sudo API_HOST=api.example.com PANEL_HOST=panel.example.com \
#        PORTAL_HOST=portal.example.com ACME_EMAIL=you@example.com \
#        bash install.sh
#
# Installs the latest release unless REKEY_VERSION names a tag or branch. Safe
# to run again, which is how you upgrade: it keeps the secrets it wrote the
# first time, backs up the database, checks out the version and rebuilds. Point
# the three hostnames at this server before running, or the certificates cannot
# be issued.

set -euo pipefail

: "${API_HOST:?set API_HOST, e.g. api.example.com}"
: "${PANEL_HOST:?set PANEL_HOST, e.g. panel.example.com}"
: "${PORTAL_HOST:?set PORTAL_HOST, e.g. portal.example.com}"
: "${ACME_EMAIL:?set ACME_EMAIL, the address for certificate expiry notices}"
REKEY_REPO="${REKEY_REPO:-https://github.com/rekey-dev/rekey.git}"
REKEY_VERSION="${REKEY_VERSION:-}"
REKEY_DIR="${REKEY_DIR:-/opt/rekey}"

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this as root (sudo)." >&2
  exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y
  apt-get install -y ca-certificates curl git openssl
  curl -fsSL https://get.docker.com | sh
fi
command -v git >/dev/null 2>&1 || apt-get install -y git

# The three Next.js builds need more memory than a 4 GB server has free.
if [ ! -f /swapfile ] && [ "$(awk '/MemTotal/ {print $2}' /proc/meminfo)" -lt 7000000 ]; then
  fallocate -l 4G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

if [ -d "$REKEY_DIR/.git" ]; then
  git -C "$REKEY_DIR" fetch --tags origin
else
  git clone "$REKEY_REPO" "$REKEY_DIR"
fi

ENV_FILE="$REKEY_DIR/.env"

# Compose names the project after the directory. A database volume of that name
# means there is data here to protect; a clone or a failed first build does not.
project="${COMPOSE_PROJECT_NAME:-$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' "$ENV_FILE" 2>/dev/null | tail -n 1 || true)}"
[ -n "$project" ] || project="$(basename "$REKEY_DIR" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9_-]//g; s/^[_-]*//')"
export REKEY_DIR COMPOSE_PROJECT_NAME="$project"
upgrading=false
if [ -n "$(docker volume ls -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.volume=rekey_postgres)" ]; then
  upgrading=true
fi

migrations_in() { git -C "$REKEY_DIR" ls-tree --name-only "$1" prisma/migrations/ | LC_ALL=C sort; }

if [ -z "$REKEY_VERSION" ]; then
  # Releases are tagged vX.Y.Z; a tag with a suffix is a pre-release.
  REKEY_VERSION="$(git -C "$REKEY_DIR" tag --list --sort=-version:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sed -n 1p || true)"
  if [ -z "$REKEY_VERSION" ] || ! git -C "$REKEY_DIR" cat-file -e "$REKEY_VERSION:deploy/vm/docker-compose.traefik.yml" 2>/dev/null; then
    echo "WARNING: no release that supports this install was found in $REKEY_REPO, so this installs the main branch. Set REKEY_VERSION to choose a version." >&2
    REKEY_VERSION=main
  elif [ "$upgrading" = true ] && [ -n "$(LC_ALL=C comm -23 <(migrations_in HEAD) <(migrations_in "$REKEY_VERSION"))" ]; then
    echo "This server runs code newer than $REKEY_VERSION, the latest release, and its database may already have changes that release cannot use. Nothing was changed." >&2
    echo "Name the version to install, e.g. REKEY_VERSION=main, or wait for the next release." >&2
    exit 1
  fi
fi

old_version="$(git -C "$REKEY_DIR" describe --tags --always)"
if [ "$upgrading" = true ]; then
  echo "Backing up before the upgrade."
  COMPOSE_IGNORE_ORPHANS=true docker compose --project-directory "$REKEY_DIR" -f "$REKEY_DIR/docker-compose.prod.yml" up -d --no-recreate --wait postgres
  if ! bash "$REKEY_DIR/deploy/vm/backup.sh"; then
    echo "The backup failed, so the upgrade stopped before changing anything. Fix the cause above and run this again." >&2
    exit 1
  fi
fi

git -C "$REKEY_DIR" checkout --quiet "$REKEY_VERSION"
git -C "$REKEY_DIR" pull --quiet --ff-only origin "$REKEY_VERSION" 2>/dev/null || true
new_version="$(git -C "$REKEY_DIR" describe --tags --always)"
if [ "$upgrading" = true ]; then
  echo "Upgrading Rekey: $old_version -> $new_version"
else
  echo "Installing Rekey $new_version"
fi
cd "$REKEY_DIR"

touch "$ENV_FILE"
chmod 600 "$ENV_FILE"

# Writes KEY=value unless the file already has KEY, so a second run never
# replaces a secret that data was encrypted with.
keep_or_set() {
  grep -q "^$1=" "$ENV_FILE" || echo "$1=$2" >> "$ENV_FILE"
}
# Hostnames and the email follow what was passed this time.
set_value() {
  sed -i "/^$1=/d" "$ENV_FILE"
  echo "$1=$2" >> "$ENV_FILE"
}

set_value API_HOST "$API_HOST"
set_value PANEL_HOST "$PANEL_HOST"
set_value PORTAL_HOST "$PORTAL_HOST"
set_value ACME_EMAIL "$ACME_EMAIL"
keep_or_set POSTGRES_PASSWORD "$(openssl rand -hex 24)"
keep_or_set REDIS_PASSWORD "$(openssl rand -hex 24)"
keep_or_set JWT_SECRET "$(openssl rand -hex 32)"
keep_or_set ENCRYPTION_KEY "$(openssl rand -hex 32)"
keep_or_set SUPER_ADMIN_KEY "$(openssl rand -hex 32)"
keep_or_set API_PROXY_SECRET "$(openssl rand -hex 32)"
keep_or_set PANEL_PROXY_SECRET "$(openssl rand -hex 32)"
keep_or_set PORTAL_PROXY_SECRET "$(openssl rand -hex 32)"
keep_or_set INTERNAL_CALLER_SECRET "$(openssl rand -hex 32)"
# No open sign-up page on a server the internet can reach: the first account
# is made with the admin key, below.
keep_or_set OPERATOR_SIGNUP_MODE invite

docker network inspect dokploy-network >/dev/null 2>&1 || docker network create dokploy-network >/dev/null

compose() { docker compose -f docker-compose.prod.yml -f deploy/vm/docker-compose.traefik.yml "$@"; }

# Written once, so a schedule you changed or disabled stays that way.
schedule_backups() {
  local unit=/etc/systemd/system/rekey-backup
  [ ! -e "$unit.timer" ] || return 0
  if [ ! -d /run/systemd/system ]; then
    echo "WARNING: systemd is not running, so nightly backups are not scheduled. Run $REKEY_DIR/deploy/vm/backup.sh from your own scheduler." >&2
    return 0
  fi
  cat > "$unit.service" <<UNIT
[Unit]
Description=Rekey backup
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
Environment=HOME=/root "REKEY_DIR=$REKEY_DIR" "COMPOSE_PROJECT_NAME=$project"
ExecStart=/bin/bash "$REKEY_DIR/deploy/vm/backup.sh"
Nice=10
UNIT
  cat > "$unit.timer" <<UNIT
[Unit]
Description=Rekey nightly backup

[Timer]
OnCalendar=*-*-* 03:17:00
RandomizedDelaySec=15m
Persistent=true

[Install]
WantedBy=timers.target
UNIT
  systemctl daemon-reload
  systemctl enable --now rekey-backup.timer
  echo "Nightly backups are scheduled (rekey-backup.timer), kept in /var/backups/rekey."
}

# The API applies migrations before it answers, so healthy means they finished.
# A failed migration shows as a container that keeps restarting.
wait_for_api() {
  local api
  for _ in $(seq 180); do
    api="$(compose ps -aq api)"
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$api")" != healthy ] || return 0
    [ "$(docker inspect -f '{{.RestartCount}}' "$api")" -lt 5 ] || return 1
    sleep 5
  done
  return 1
}

if [ "$upgrading" = true ]; then
  if ! compose up -d --build || ! wait_for_api; then
    echo "The upgrade from $old_version to $new_version did not finish. See what the API says with:" >&2
    echo "  cd $REKEY_DIR && docker compose -f docker-compose.prod.yml logs --tail 100 api" >&2
    echo "The backup taken before the upgrade is the newest in the backups directory. Going back: docs/deploy-single-server.md, Upgrading." >&2
    exit 1
  fi
  schedule_backups
  # Each upgrade leaves the previous images and their build cache behind, which
  # fills a 40 GB disk after a few.
  docker image prune -f >/dev/null
  docker builder prune -af >/dev/null
  echo "Upgraded Rekey: $old_version -> $new_version"
  exit 0
fi

compose up -d --build
schedule_backups

cat <<DONE

Rekey is starting. The first start builds the images and takes about ten minutes.

  API     https://$API_HOST
  Panel   https://$PANEL_HOST
  Portal  https://$PORTAL_HOST

Secrets are in $ENV_FILE. Keep a copy of it somewhere safe, off this server and
apart from the backups: a backup cannot be used without its ENCRYPTION_KEY.

Create your workspace and its owner, from any machine:

  REKEY_URL=https://$API_HOST SUPER_ADMIN_KEY=<SUPER_ADMIN_KEY from $ENV_FILE> \\
    npx @rekey.dev/cli init --tenant-name "Acme" --owner-email you@example.com --app-name "Acme"

DONE
