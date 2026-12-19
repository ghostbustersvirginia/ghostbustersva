#!/bin/sh
# Refreshes VERCEL_OIDC_TOKEN without touching any other setting.
#
# `vercel env pull .env.local` would replace the whole file, so this pulls into
# a temporary file and copies only the token line. It writes the line to
# .env.local always, and to every other env file that already has one (.env,
# .env.development.local, ...): the dev server reads them all, and a stale
# token in any of them can win.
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
for file in .env .env.*; do
  case $file in .env.local | .env.example | "$pulled"*) continue ;; esac
  if [ -f "$file" ] && grep -q '^VERCEL_OIDC_TOKEN=' "$file"; then replace_token "$file"; fi
done
