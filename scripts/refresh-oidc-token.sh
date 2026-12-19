#!/bin/sh
# Refreshes VERCEL_OIDC_TOKEN without touching any other setting.
#
# `vercel env pull .env.local` would replace the whole file, so this pulls into
# a temporary file and copies only the token line. It writes the line to
# .env.local always, and to .env when .env already has one: the dev server
# reads both, and a stale token in .env would otherwise win.
set -eu
cd "$(dirname "$0")/.."

pulled=.vercel/.env.oidc
trap 'rm -f "$pulled" "$pulled.tmp"' EXIT

vercel env pull "$pulled" --yes >/dev/null
line=$(grep '^VERCEL_OIDC_TOKEN=' "$pulled") || {
  echo "vercel env pull returned no VERCEL_OIDC_TOKEN. Is the project linked?" >&2
  exit 1
}

replace_token() {
  file=$1
  grep -v '^VERCEL_OIDC_TOKEN=' "$file" > "$pulled.tmp" || true
  # Without a final newline, the token would be glued onto the last setting.
  if [ -s "$pulled.tmp" ] && [ -n "$(tail -c1 "$pulled.tmp")" ]; then echo >> "$pulled.tmp"; fi
  printf '%s\n' "$line" >> "$pulled.tmp"
  # cat keeps the file's permissions, which mv would not.
  cat "$pulled.tmp" > "$file"
  echo "Updated VERCEL_OIDC_TOKEN in $file"
}

[ -f .env.local ] || : > .env.local
replace_token .env.local
if [ -f .env ] && grep -q '^VERCEL_OIDC_TOKEN=' .env; then replace_token .env; fi
