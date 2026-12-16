#!/usr/bin/env bash
# Run on the deployment host. The operator's directory is private, each
# container receives only its own read-only single-file secret mounts.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
mkdir -p secrets
chmod 700 secrets
mode=${1:-init}
case "$mode" in
  init|rotate-private|rotate-official) ;;
  *) printf 'Usage: bash deploy/keys.sh [init|rotate-private|rotate-official]\n' >&2; exit 1 ;;
esac
if [[ "$mode" == rotate-official || ! -s secrets/official_key ]]; then
  read -rsp 'DeepSeek API Key: ' token
  printf '\n'
  if [[ ${#token} -lt 24 || "$token" =~ [[:space:]] ]]; then
    printf 'Invalid key\n' >&2
    exit 1
  fi
  printf '%s' "$token" > secrets/.official.new
  mv -f secrets/.official.new secrets/official_key
  unset token
fi
if [[ "$mode" == rotate-private || ! -s secrets/gateway_key ]]; then
  openssl rand -hex 32 > secrets/.gateway.new
  mv -f secrets/.gateway.new secrets/gateway_key
fi
tr -d '\r\n' < secrets/gateway_key | openssl dgst -sha256 -r | cut -d ' ' -f 1 > secrets/.digest.new
mv -f secrets/.digest.new secrets/gateway_key_hash
chmod 444 secrets/gateway_key secrets/gateway_key_hash secrets/official_key
printf 'Keys ready. Recreate the affected containers after rotation.\n'
