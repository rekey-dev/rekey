# shellcheck shell=bash
# shellcheck disable=SC2034 # used by the scripts that source this
#
# What backup.sh and restore.sh share: settings, the lock, and how to find the
# running stack. Sourced, not run.
#
# Containers and volumes are found by the labels Compose gives them, not by
# running `docker compose`, so a backup still works when .env lacks a setting
# that a newer compose file requires.

REKEY_DIR="${REKEY_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
DB_USER=rekey
DB_NAME=rekey
ENV_FILE="$REKEY_DIR/.env"

say() { echo "[$(date -u +%H:%M:%S)] $*"; }
die() { echo "ERROR: $*" >&2; exit 1; }

# A setting from the environment, else from .env, else the default. .env is
# read as text because sourcing it would run whatever a value contains.
setting() {
  local value="${!1:-}"
  if [ -z "$value" ] && [ -r "$ENV_FILE" ]; then
    value="$(sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1)"
    value="${value%\"}"; value="${value#\"}"
    value="${value%\'}"; value="${value#\'}"
  fi
  printf '%s' "${value:-${2:-}}"
}

# The name Compose derives from the directory unless one is set.
PROJECT="$(setting COMPOSE_PROJECT_NAME)"
[ -n "$PROJECT" ] || PROJECT="$(basename "$REKEY_DIR" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9_-]//g; s/^[_-]*//')"

BACKUP_DIR="$(setting BACKUP_DIR /var/backups/rekey)"

# The running container of a service, or nothing.
container() {
  docker ps -q --filter "label=com.docker.compose.project=$PROJECT" \
    --filter "label=com.docker.compose.service=$1" | head -n 1
}

# The full name of a volume from the compose file, or nothing.
volume() {
  docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT" \
    --filter "label=com.docker.compose.volume=$1" | head -n 1
}

find_postgres() {
  POSTGRES="$(container postgres)"
  [ -n "$POSTGRES" ] || die "no running postgres container for the '$PROJECT' stack. Start it, or set REKEY_DIR or COMPOSE_PROJECT_NAME if the stack is named differently."
  # Already on the server and has tar, so nothing is downloaded.
  TOOL_IMAGE="$(docker inspect -f '{{.Image}}' "$POSTGRES")"
}

# Inside the container, so the client always matches the server's version.
pg() { docker exec -i -e PGOPTIONS="-c client_min_messages=warning" "$POSTGRES" "$@"; }
sql() { pg psql -X -q -At -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$1" -c "$2"; }

# Enough to tell two keys apart, useless for finding the key.
encryption_key_fingerprint() {
  local key
  key="$(setting "${1:-ENCRYPTION_KEY}")"
  if [ -z "$key" ]; then echo unknown; return; fi
  printf '%s' "$key" | sha256sum | cut -c1-16
}

rekey_version() {
  git -c safe.directory="$REKEY_DIR" -C "$REKEY_DIR" describe --tags --always 2>/dev/null || echo unknown
}

# One backup or restore at a time.
take_lock() {
  mkdir -p "$BACKUP_DIR"
  exec 9>"$BACKUP_DIR/.lock"
  flock -w 3600 9 || die "another backup or restore has held $BACKUP_DIR/.lock for an hour."
}
