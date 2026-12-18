#!/usr/bin/env bash
# Stage B on the server, run per environment after the release has been unpacked into
# /srv/$ENV/releases/$REL: install runtime deps as the service user, copy the database,
# migrate, point current at it.
# Usage: bash -s -- <env> <release-name>
set -euo pipefail
env="$1"; rel="$2"
dir="/srv/$env/releases/$rel"
test -d "$dir/api" || { echo "missing $dir/api"; exit 1; }
chown -R "$env:$env" "$dir"

echo "== $env: npm install (runtime only)"
cd "$dir/api"
sudo -u "$env" -H env HOME="/srv/$env" npm install --omit=dev --no-audit --no-fund --loglevel=error 2>&1 | tail -3
node -e "require('/srv/$env/releases/$rel/api/node_modules/@node-rs/argon2'); console.log('argon2 native binding loads')"

echo "== $env: database copy before migrating"
# The only way back from a migration that is not additive (0028): restore this, then point current back.
# Root writes this file, so it must live where the service user can write nothing: /srv/$env and its
# backups folder belong to the service user, who could otherwise plant a link at the file name and make
# root overwrite any file, or swap the copy. /srv is root's; /srv/db-copies/$env is root's, mode 700.
copies_root="/srv/db-copies"
copies="$copies_root/$env"
for d in "$copies_root" "$copies"; do
  if [ -L "$d" ]; then echo "$d is a symbolic link; not migrating"; exit 1; fi
  [ -d "$d" ] || install -d -o root -g root -m 700 "$d"
  if [ "$(stat -c '%u %a' "$d")" != "0 700" ]; then echo "$d is not root's with mode 700; not migrating"; exit 1; fi
done
# A new file that cannot already exist (mktemp creates it exclusively, mode 600), renamed only when
# complete so a half-written copy never looks like a backup; set -e stops the release here, before
# migrating, if the copy fails. Restore it with a redirect (runbook), so postgres need not read the file.
tmp="$(mktemp "$copies/.partial.XXXXXXXX")"
sudo -u postgres pg_dump --format=custom "$env" > "$tmp"
test -s "$tmp" || { echo "pg_dump wrote nothing; not migrating"; exit 1; }
dump="$copies/before-migrate-$rel-$(date -u +%Y%m%dT%H%M%SZ).dump"
mv -T --no-clobber "$tmp" "$dump"
test -f "$dump" && [ ! -e "$tmp" ] || { echo "could not name the copy $dump; not migrating"; exit 1; }
# A fingerprint to check before any restore: sha256sum -c "$dump.sha256"
( cd "$copies" && sha256sum "$(basename "$dump")" > "$(basename "$dump").sha256" )
chmod 600 "$dump" "$dump.sha256"
echo "   $dump"

echo "== $env: migrate"
if grep -q '^BOT_TOKEN=REPLACE_WITH' "/srv/$env/shared/.env"; then
  # Config validation needs a token-shaped value; migrations never call Telegram
  sudo -u "$env" -H env MIGRATIONS_DIR="$dir/api/drizzle" BOT_TOKEN=1:placeholder-token-for-migrations-only-0000 \
    node --env-file="/srv/$env/shared/.env" dist/migrate.js
else
  sudo -u "$env" -H env MIGRATIONS_DIR="$dir/api/drizzle" node --env-file="/srv/$env/shared/.env" dist/migrate.js
fi

echo "== $env: current -> $rel"
ln -sfn "$dir" "/srv/$env/current.new" && mv -Tf "/srv/$env/current.new" "/srv/$env/current"
readlink "/srv/$env/current"
