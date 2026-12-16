#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
dest="backups/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p backups
work=$(mktemp -d backups/.pending.XXXXXXXX)
cleanup() {
  if [[ -d "$work" ]]; then
    rm -f -- "$work/chat.sqlite" "$work/gateway.sqlite" "$work/SHA256SUMS"
    rmdir -- "$work"
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
docker compose exec -T app node build/cloud/backup.js chat > "$work/chat.sqlite"
docker compose exec -T gateway node build/cloud/backup.js gateway > "$work/gateway.sqlite"
test -s "$work/chat.sqlite"
test -s "$work/gateway.sqlite"
(cd "$work" && sha256sum chat.sqlite gateway.sqlite > SHA256SUMS)
# Publish both snapshots atomically on the same filesystem. Never replace a backup.
mv -Tn -- "$work" "$dest"
if [[ -d "$work" ]]; then
  printf 'Backup destination already exists. Try again in a second.\n' >&2
  exit 1
fi
trap - EXIT HUP INT TERM
printf 'Snapshots written to %s\n' "$dest"
