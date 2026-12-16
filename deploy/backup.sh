#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
dest="backups/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p backups
mkdir "$dest"
docker compose exec -T app node build/cloud/backup.js chat > "$dest/chat.sqlite"
docker compose exec -T gateway node build/cloud/backup.js gateway > "$dest/gateway.sqlite"
(cd "$dest" && sha256sum chat.sqlite gateway.sqlite > SHA256SUMS)
printf 'Snapshots written to %s\n' "$dest"
