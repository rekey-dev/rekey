#!/usr/bin/env bash
# Writes one archive of a running single-server install: the Postgres database
# and, when bundled installer storage is on, its files.
#
#   sudo bash /opt/rekey/deploy/vm/backup.sh
#
# .env is left out on purpose. The database holds secrets encrypted with
# ENCRYPTION_KEY, so an archive that carried the key would give both away at
# once, and one without it is useless until you supply the key: keep a copy of
# .env somewhere else.
#
# Settings, from the environment or .env:
#   BACKUP_DIR          where archives go (/var/backups/rekey)
#   BACKUP_KEEP         how many to keep (14)
#   BACKUP_STORAGE      "skip" leaves installer files out
#   BACKUP_S3_URI       also upload to s3://bucket/path, with the aws CLI
#   BACKUP_S3_ENDPOINT  for a store other than AWS, e.g. R2
#
# Exits non-zero if any step fails. Restore with restore.sh.

set -euo pipefail
umask 077
# shellcheck source=deploy/vm/stack.sh
. "$(dirname "${BASH_SOURCE[0]}")/stack.sh"

KEEP="$(setting BACKUP_KEEP 14)"
[[ "$KEEP" =~ ^[1-9][0-9]*$ ]] || die "BACKUP_KEEP must be a whole number of 1 or more, not '$KEEP'."
S3_URI="$(setting BACKUP_S3_URI)"
S3_ENDPOINT="$(setting BACKUP_S3_ENDPOINT)"
if [ -n "$S3_URI" ]; then
  [[ "$S3_URI" == s3://* ]] || die "BACKUP_S3_URI must start with s3://, not '$S3_URI'."
  command -v aws >/dev/null 2>&1 || die "BACKUP_S3_URI is set but the aws CLI is not installed."
fi

find_postgres
take_lock
# Left by a run that was killed. Nobody else can be writing one: we hold the lock.
rm -rf "$BACKUP_DIR"/.partial-*

STORAGE_VOLUME=""
[ "$(setting BACKUP_STORAGE)" = skip ] || STORAGE_VOLUME="$(volume rekey_release_storage)"

# A full disk would stop Postgres itself, so check first. The dump is
# compressed, so the database's size on disk is more than it needs.
database_kb="$(sql "$DB_NAME" "SELECT pg_database_size('$DB_NAME') / 1024")"
needed_kb=$(( database_kb + 512 * 1024 ))
if [ -n "$STORAGE_VOLUME" ]; then
  storage_kb="$(docker run --rm --network none -v "$STORAGE_VOLUME:/data:ro" --entrypoint sh "$TOOL_IMAGE" -c 'du -sk /data 2>/dev/null | cut -f1')"
  needed_kb=$(( needed_kb + storage_kb ))
fi
free_kb="$(df -Pk "$BACKUP_DIR" | awk 'NR == 2 {print $4}')"
[ "$free_kb" -gt "$needed_kb" ] || die "$BACKUP_DIR has $((free_kb / 1024)) MB free and this backup may need $((needed_kb / 1024)) MB. Lower BACKUP_KEEP, or point BACKUP_DIR at a bigger disk."

name="rekey-$(date -u +%Y%m%dT%H%M%SZ).tar"
archive="$BACKUP_DIR/$name"
[ ! -e "$archive" ] || die "$archive already exists."
partial="$(mktemp -d "$BACKUP_DIR/.partial-XXXXXX")"
trap 'rm -rf "$partial"' EXIT

say "Dumping the database"
pg pg_dump -U "$DB_USER" -d "$DB_NAME" -Fc > "$partial/rekey.dump"
pg pg_restore --list < "$partial/rekey.dump" > /dev/null

{
  echo "created_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "rekey_version=$(rekey_version)"
  echo "encryption_key_fingerprint=$(encryption_key_fingerprint)"
  echo "installer_storage=$([ -n "$STORAGE_VOLUME" ] && echo included || echo none)"
  echo "database_sha256=$(sha256sum "$partial/rekey.dump" | cut -d' ' -f1)"
} > "$partial/manifest.txt"

# The files are copied after the dump, so every installer the dump names is
# either in the copy or was deleted in between.
mounts=(-v "$partial/manifest.txt:/stage/manifest.txt:ro" -v "$partial/rekey.dump:/stage/rekey.dump:ro")
contents=(manifest.txt rekey.dump)
if [ -n "$STORAGE_VOLUME" ]; then
  say "Copying installer storage"
  mounts+=(-v "$STORAGE_VOLUME:/stage/release-storage:ro")
  contents+=(release-storage)
fi

# tar fails when a file is deleted while it reads, which a running store does
# from time to time. A second look normally succeeds.
written=false
for _ in 1 2 3; do
  if docker run --rm --network none "${mounts[@]}" --entrypoint tar "$TOOL_IMAGE" \
    -C /stage -cf - "${contents[@]}" > "$partial/$name"; then
    written=true
    break
  fi
done
[ "$written" = true ] || die "could not write the archive."
tar -tf "$partial/$name" > /dev/null
mv "$partial/$name" "$archive"
say "Wrote $archive ($(du -h "$archive" | cut -f1))"

archives=("$BACKUP_DIR"/rekey-????????T??????Z.tar)
for (( i = 0; i < ${#archives[@]} - KEEP; i++ )); do
  rm -f -- "${archives[$i]}"
  say "Removed ${archives[$i]}, keeping the newest $KEEP"
done

if [ -n "$S3_URI" ]; then
  say "Uploading to ${S3_URI%/}/$name"
  aws s3 cp --only-show-errors ${S3_ENDPOINT:+--endpoint-url "$S3_ENDPOINT"} "$archive" "${S3_URI%/}/$name" \
    || die "the upload failed. The archive is still at $archive."
fi
