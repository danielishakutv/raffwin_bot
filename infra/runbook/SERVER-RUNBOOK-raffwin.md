# Raffle Win: server runbook

Raffle Win is a web app (and PWA) with its API, and an admin website on a host of its own.
Players sign up with a phone or an email on `<live-host>` (test: `<test-host>`); admins sign
in on `<admin-host>`. The old bots, `@raffwin_bot` (live) and `@raffwin_test_bot` (test), now
only answer with the move notice and reach the people who joined on Telegram. One Linux
server runs both environments, behind Cloudflare.

## What runs where

| | live | test |
|---|---|---|
| Linux user | `raffwin` | `raffwintest` |
| Releases | `/srv/raffwin/releases/raffwin-<sha>`, `current` symlink | `/srv/raffwintest/releases/...` |
| Env file (secrets, mode 600) | `/srv/raffwin/shared/.env` | `/srv/raffwintest/shared/.env` |
| API | `raffwin-api.service`, 127.0.0.1:3120 | `raffwintest-api.service`, 127.0.0.1:3110 |
| Database | PostgreSQL 14 database and role `raffwin` | database and role `raffwintest` |
| Web server | Apache vhost `sites-available/<live-host>.conf` | `sites-available/<test-host>.conf` |
| TLS | Let's Encrypt (webroot `/var/www/acme-challenge`); a deploy hook reloads Apache on renewal | same |
| Backups | `/srv/raffwin/backups/*.dump`, nightly 02:40 (`/etc/cron.d/raffwin-backup`) | `/srv/raffwintest/backups` |
| Admin secrets | `/root/raffwin-secrets/raffwin.txt` (root only) | `/root/raffwin-secrets/raffwintest.txt` |

Apache serves the built Mini App from `current/web` and proxies `/api/*` to the API:
`/api/v1/*` (player API), `/api/admin/v1/*` (admin API), `/api/telegram/webhook` (the bot).

## Is it up?

    curl -s https://<test-host>/api/health     # {"ok":true,"db":"up","env":"staging","commit":"..."}
    curl -s https://<live-host>/api/health     # "env":"production"
    systemctl status raffwintest-api raffwin-api
    journalctl -u raffwin-api -n 50 -o cat

## First install

    TEST_HOST=<test-host> LIVE_HOST=<live-host> bash infra/scripts/server-provision.sh
    # put each bot token into /srv/<env>/shared/.env (BOT_TOKEN=...)
    # upload a release (see "Deploying"), then:
    TEST_HOST=... LIVE_HOST=... ADMIN_USERNAME=owner ADMIN_NAME="Owner Name" ADMIN_TELEGRAM=<telegram username> \
      bash infra/scripts/server-web-and-services.sh <sha>
    certbot certonly --webroot -w /var/www/acme-challenge -d <host>     # once DNS points at the server,
    # then point SSLCertificateFile/KeyFile in the vhost at /etc/letsencrypt/live/<host>/ and reload Apache
    cd /srv/<env>/current/api && sudo -u <env> node --env-file=/srv/<env>/shared/.env dist/setup-bot.js

(Before the web platform the bots also opened a Main Mini App; since the 2026-12 release that
is switched off, see below.)

## Admin

Admins sign in on the admin website (`<admin-host>`): the master password, their username
and password, then a second step (an authenticator code, a code by email, or a code by
Telegram for an admin bound to the bot). An admin who never signed in, or whose second
factor was reset from the shell, may enrol an authenticator once. Admin > Settings > My
account changes your own password and email. Admin > Admins adds, resets and disables
admins; roles and their permissions are in Admin > Roles. Every admin request is in the
hash-chained `audit_log` (Admin > Audit > Verify).

From the server's shell (as the service user, in `/srv/<env>/current/api`):

    sudo -u <env> node --env-file=/srv/<env>/shared/.env dist/admin-set-master.js
        # sets the master password (typed twice, hidden); stored hashed in the database,
        # it wins over ADMIN_MASTER_PASSWORD_HASH in the env file. Audited.
    sudo -u <env> node --env-file=/srv/<env>/shared/.env dist/admin-reset-2fa.js --username <admin> --reason "<why>"
        # an admin lost their authenticator and recovery codes: clears them, ends their
        # sessions and trusted devices, allows one new enrolment. Audited.
    sudo -u <env> node --env-file=/srv/<env>/shared/.env dist/create-admin.js ...
        # the first super admin, when there is none

Without a master password (neither the database nor ADMIN_MASTER_PASSWORD_HASH) admin
sign-in answers "not ready"; the API says so in its log at start.

## Deploying a new version

Build `apps/api` (tsup) and `apps/miniapp` (`build:staging` for test, `build` for live). Copy
the API's `dist`, `drizzle` and a runtime-only `package.json` plus the web `dist` into a
release folder, upload it to `/srv/<env>/releases/<env>-<sha>`, then:

    bash infra/scripts/release-install.sh <env> <env>-<sha>     # npm install, database copy, migrate, switch current
    bash infra/scripts/release-activate.sh <env> <sha> <port>   # permissions, commit label, restart, health

Rollback, for a release at or after migration 0028 (the web platform, December 2026):
**do not** just point `current` back at an older release. 0028 is not only additive: it
lets `telegram_id` be empty on users, notifications and purchases and queues text-message
and email rows in `notifications`. A release before it (for example 4c5ee9d) sends every
pending row by Telegram with no channel filter, so each queued text or email fails there
and is lost, and players without a Telegram id can break its screens. Instead, either:

1. restore the copy `release-install.sh` takes just before it migrates,
   `/srv/db-copies/<env>/before-migrate-<release>-<UTC time>.dump` (a root-only folder, so
   the service user cannot swap it). Check it first with
   `cd /srv/db-copies/<env> && sha256sum -c <that file>.sha256`, then restore it through a
   redirect: `sudo -u postgres pg_restore --clean --if-exists -d <env> < <that file>`,
   with the service stopped as in "Restore a backup"), then point `current` back and
   restart; anything players did since that copy is lost, so do this only straight after a
   failed deploy; or
2. start the older release with `WORKERS=off` in the env file (HTTP only, no sender loops),
   so queued texts and emails wait untouched until you roll forward again.

Earlier releases (before 0028): point `current` back at the previous release folder and
restart the service; their migrations only added tables.

## Release 2026-12: the web platform

Before the first deploy of this release, in `/srv/<env>/shared/.env`:

| Key | What it is | Without it |
|---|---|---|
| `NODE_ENV` | `production` (live) or `staging` (test). Left out, it is production. | - |
| `PUBLIC_APP_URL` | the player site, `https://<live-host>/` | no top-up, account links, unsubscribe links or links in messages |
| `ADMIN_APP_URL` | the admin site, `https://<admin-host>/` | admin reset links point at `<PUBLIC_APP_URL>/admin` |
| `CORS_ORIGINS` | the player and admin sites, comma-separated, `https://` only | the API refuses to start (any `http://` origin is refused too) |
| `ADMIN_DATA_KEY` | 32 random bytes, base64url (43 characters): `openssl rand -base64 32 \| tr '+/' '-_' \| tr -d '='` | no provider key (Termii, ZeptoMail, Paystack) or authenticator can be saved: sign-up and top-up stay off |
| `TELEGRAM_LOGIN` | `legacy` (people who joined on Telegram and have no password yet) or `off`. `full` is refused. | `legacy` |
| `BOT_TOKEN` | optional now; keep it to reach the legacy players | nothing is sent on Telegram |

Keep `ADMIN_DATA_KEY` in `/root/raffwin-secrets/<env>.txt` too: losing it makes every saved
provider key and authenticator unreadable. The API logs a warning at start for each missing
key that switches a feature off: `journalctl -u <env>-api -n 50 -o cat | grep -i 'not set'`.

After the deploy:

1. Run `dist/setup-bot.js` again (see "First install"): the bot gets its move-notice
   commands and its menu button back to the command list.
2. In @BotFather, for each bot: Bot Settings > Configure Mini App > switch the Main Mini App
   off. There is no Mini App to open any more (the web app replaced it).
3. Set the master password if the env file has none: `dist/admin-set-master.js` above.
4. Admin > Settings > Integrations: save the Termii, ZeptoMail and Paystack keys (live keys
   `sk_live_` on live, `sk_test_` on test), press each card's "Send test", and add the
   Paystack webhook address shown there to the payment forwarder's target list.
5. Check from outside: `curl -s https://<live-host>/api/v1/public/config` shows
   `"signup":{"phone":true,"email":true}` and `"topup":{"enabled":true}`.

## Restore a backup

    systemctl stop <env>-api
    sudo -u postgres pg_dump --format=custom <env> > /srv/<env>/backups/before-restore.dump
    sudo -u postgres pg_restore --clean --if-exists -d <env> /srv/<env>/backups/<file>.dump
    systemctl start <env>-api

Backups are local to the server. Copy them to a second location as well.

## Data reset and player delete (super admin)

Admin > Settings > Reset data clears players, raffles, finance and/or messages; Admin >
Players > a player > Delete player for good removes one player. Both first save
`/srv/<env>/backups/<NODE_ENV>-before-reset-<UTC time>Z.dump` (or `-before-player-delete-`)
as the service user and refuse to wipe anything if that fails. They need, in
`/srv/<env>/shared/.env`, `RESET_BACKUP_DIR=/srv/<env>/backups`, and in the unit
`ReadWritePaths=/srv/<env>/backups`; without either they are switched off. Undo a reset by
restoring that file as above. The audit log (`data.reset`, `user.delete`) names the file.
"Test money" is refused while any in-app top-up is pending or flagged: resolve those in
Admin > Payments first.

## If it is down

1. `systemctl status <env>-api`. Crashed? Check `journalctl -u <env>-api -n 100`.
2. A config error names the bad variable when the API starts (`Invalid API environment: ...`).
3. `curl -s http://127.0.0.1:<port>/health`: `"db":"down"` means PostgreSQL.
4. Through Apache: `curl -sk --resolve <host>:443:127.0.0.1 https://<host>/api/health`.
5. From outside: `curl -s https://<host>/api/health`.
