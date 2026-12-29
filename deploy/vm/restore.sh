#!/usr/bin/env bash
# Replaces the data of a single-server install with an archive from backup.sh.
#
#   sudo bash /opt/rekey/deploy/vm/restore.sh --confirm /var/backups/rekey/rekey-20260801T031700Z.tar
#
#   --confirm         required: without it nothing is changed
#   --database-only   leave installer storage as it is
#   --different-key   restore although .env has another ENCRYPTION_KEY than the
#                     one the archive was made with
#
# The API is stopped first and started at the end. The archive is loaded beside
# the current database and swapped in only once it has loaded in full, so a
# failed restore leaves you with the data you had. The replaced database is
# kept as rekey_before_restore until the next restore.

set -euo pipefail
umask 077
# shellcheck source=deploy/vm/stack.sh
. "$(dirname "${BASH_SOURCE[0]}")/stack.sh"

usage="usage: restore.sh --confirm [--database-only] [--different-key] <archive>"
confirmed=false database_only=false different_key=false archive=""
for arg in "$@"; do
  case "$arg" in
    --confirm) confirmed=true ;;
    --database-only) database_only=true ;;
    --different-key) different_key=true ;;
    -*) die "unknown option $arg. $usage" ;;
    *) [ -z "$archive" ] || die "$usage"; archive="$arg" ;;
  esac
done
[ -n "$archive" ] || die "$usage"
[ -r "$archive" ] || die "cannot read $archive."
archive="$(realpath "$archive")"

# The proxy comes from a second compose file, which would count as an orphan here.
export COMPOSE_IGNORE_ORPHANS=true
compose() { docker compose --project-directory "$REKEY_DIR" -p "$PROJECT" -f "$REKEY_DIR/docker-compose.prod.yml" "$@"; }

find_postgres
take_lock

work="$(mktemp -d "$BACKUP_DIR/.restore-XXXXXX")"
api_stopped=false
swapped=false
stopped_storage=""
on_exit() {
  local status=$?
  rm -rf "$work"
  [ -z "$stopped_storage" ] || docker start "$stopped_storage" >/dev/null || true
  if [ "$status" -ne 0 ] && [ "$api_stopped" = true ]; then
    if [ "$swapped" = true ]; then
      echo "The archive is restored, but a later step failed. Trying to start the API." >&2
    else
      echo "The restore did not finish. The database is the one you had before; starting the API on it." >&2
      sql postgres "DROP DATABASE IF EXISTS rekey_restoring WITH (FORCE)" || true
    fi
    compose up -d --no-build --no-deps api >&2 || true
  fi
}
trap on_exit EXIT

# Everything that can be checked is checked before the API stops.
tar -tf "$archive" > "$work/files.txt" || die "$archive is damaged or is not a backup archive."
tar -xf "$archive" -C "$work" manifest.txt rekey.dump || die "$archive is not an archive made by backup.sh."
field() { sed -n "s/^$1=//p" "$work/manifest.txt"; }
echo "$(field database_sha256)  $work/rekey.dump" | sha256sum --check --status || die "the database dump in $archive is damaged."

echo "Archive:  $archive"
echo "Made at:  $(field created_at), by Rekey $(field rekey_version)"
echo "Storage:  $(field installer_storage)"
echo "Server:   Rekey $(rekey_version) in $REKEY_DIR"

theirs="$(field encryption_key_fingerprint)"
under_previous_key=false
if [ -n "$(setting ENCRYPTION_KEY_PREVIOUS)" ] && [ "$theirs" = "$(encryption_key_fingerprint ENCRYPTION_KEY_PREVIOUS)" ]; then
  under_previous_key=true
fi
if [ "$theirs" != "$(encryption_key_fingerprint)" ] && [ "$under_previous_key" = false ] && [ "$different_key" = false ]; then
  die "this archive was made with another ENCRYPTION_KEY than the one in $ENV_FILE. Provider credentials, two-factor secrets and signing keys in it would be unreadable. Put the old key in $ENV_FILE as ENCRYPTION_KEY_PREVIOUS, or pass --different-key if it is lost."
fi

restore_storage=false
if [ "$(field installer_storage)" = included ] && [ "$database_only" = false ]; then
  restore_storage=true
  STORAGE_VOLUME="$(volume rekey_release_storage)"
  [ -n "$STORAGE_VOLUME" ] || die "the archive has installer files and this server has no installer storage. Turn it on first (DEPLOY.md, Installer storage), or pass --database-only."
fi

if [ "$confirmed" = false ]; then
  echo "Nothing was changed. This replaces everything written since the archive was made: customers, payments, licences." >&2
  echo "Run it again with --confirm to go ahead." >&2
  exit 2
fi

say "Stopping the API"
api_stopped=true
compose stop api

say "Loading the database"
sql postgres "DROP DATABASE IF EXISTS rekey_restoring WITH (FORCE)"
sql postgres "CREATE DATABASE rekey_restoring OWNER $DB_USER"
pg pg_restore -U "$DB_USER" -d rekey_restoring --no-owner --exit-on-error < "$work/rekey.dump"

# The API applies migrations the archive lacks, but cannot undo ones it has.
sql rekey_restoring 'SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL' | LC_ALL=C sort > "$work/in-archive.txt"
find "$REKEY_DIR/prisma/migrations" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | LC_ALL=C sort > "$work/in-code.txt"
newer="$(LC_ALL=C comm -23 "$work/in-archive.txt" "$work/in-code.txt")"
[ -z "$newer" ] || die "the archive comes from a newer Rekey than this server runs. Install $(field rekey_version) first. Migrations this server does not have: $(echo "$newer" | tr '\n' ' ')"

if [ "$restore_storage" = true ]; then
  say "Restoring installer storage"
  stopped_storage="$(container release-storage)"
  [ -z "$stopped_storage" ] || docker stop "$stopped_storage" >/dev/null
  # Unpacked beside the current files first, so running out of disk leaves them alone.
  docker run --rm --network none -v "$STORAGE_VOLUME:/data" -v "$archive:/backup.tar:ro" --entrypoint sh "$TOOL_IMAGE" -ec '
    rm -rf /data/.restoring
    mkdir /data/.restoring
    if ! tar -xf /backup.tar -C /data/.restoring release-storage; then rm -rf /data/.restoring; exit 1; fi
    find /data -mindepth 1 -maxdepth 1 ! -name .restoring -exec rm -rf {} +
    find /data/.restoring/release-storage -mindepth 1 -maxdepth 1 -exec mv {} /data/ \;
    rm -rf /data/.restoring'
fi

say "Swapping the databases"
sql postgres "DROP DATABASE IF EXISTS rekey_before_restore WITH (FORCE)"
pg psql -X -q -v ON_ERROR_STOP=1 -U "$DB_USER" -d postgres > /dev/null <<SQL
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname IN ('$DB_NAME', 'rekey_restoring');
BEGIN;
ALTER DATABASE $DB_NAME RENAME TO rekey_before_restore;
ALTER DATABASE rekey_restoring RENAME TO $DB_NAME;
COMMIT;
SQL
swapped=true
sql "$DB_NAME" ANALYZE

if [ -n "$stopped_storage" ]; then
  docker start "$stopped_storage" >/dev/null
  stopped_storage=""
fi

say "Starting the API"
compose up -d --no-build --no-deps api
api_stopped=false

cat <<DONE
Restored. The API applies any newer migrations as it starts; check it with
  curl -s https://$(setting API_HOST your-api-host)/health
The database it replaced is kept as rekey_before_restore. To free its space:
  docker exec $POSTGRES dropdb -U $DB_USER rekey_before_restore
DONE
if [ "$under_previous_key" = true ]; then
  cat <<DONE
The archive was made under ENCRYPTION_KEY_PREVIOUS. Keep that line in $ENV_FILE until you have run
  docker compose -f docker-compose.prod.yml exec api node apps/api/dist/scripts/reencrypt-secrets.js
DONE
fi
