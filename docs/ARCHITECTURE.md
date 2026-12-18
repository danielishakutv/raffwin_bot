# Raffle Win: architecture

How the system works and why it is built this way. For running a server, see
`infra/runbook/SERVER-RUNBOOK-raffwin.md`; for local development, see `README.md`.

## 1. Shape of the system

```
Telegram client ──(opens Mini App)──> https://<host>/          static Mini App (Apache)
        │                                    │ fetch /api/v1/*, /api/admin/v1/*
        │                                    ▼
        └──(bot updates)──> https://<host>/api/telegram/webhook ──> API (Node, Express) ──> PostgreSQL
```

- **One host per environment.** The live and test hosts each serve the Mini App and its API
  (`/api`, proxied by Apache to the API on localhost). There is no other website, no admin
  domain and no public sign-up page.
- **Telegram is the only way in.** Telegram loads the Mini App from its public HTTPS address,
  so the page itself can be fetched by anyone. But it shows "Open in Telegram" outside
  Telegram, and every API call needs launch data signed by the bot.
- **Cloudflare** sits in front of both hosts (DNS, TLS at the edge, caching of static files
  only; the API sends `no-store`).

## 2. Code layout

A pnpm workspace:

- `packages/shared`: domain types, error codes, field validation, zod request schemas, the
  hourly rate rule and the referral rule. Both apps import these, so the form, the API and
  the tests cannot disagree.
- `apps/api`: Express 5 API, Drizzle ORM migrations, the Telegram bot (grammY) as a webhook
  route, and command-line tools (migrate, create-admin, master-hash, setup-bot, sample-raffles,
  dev-seed). Bundled with tsup; `@raffwin/shared` is bundled in.
- `apps/miniapp`: React 19 + Vite + Tailwind + Zustand. Without `VITE_API_URL` it runs on
  in-browser demo data (`src/api/mock.ts`). With it, it uses the real API
  (`src/api/http.ts`). Both expose the same functions, so screens never know which one they use.

## 3. Identity and sessions

**Players.** The Mini App posts Telegram's `initData` to `POST /v1/auth/telegram`. The API
checks it exactly as Telegram specifies: an HMAC with the bot token, an `auth_date` no older
than an hour, and a recorded reuse count. It then finds or creates the player and issues a
15-minute access token (JWT) plus a 30-day refresh token. Refresh tokens rotate. Presenting
one that was already rotated means it was copied, so every session from that login is revoked.

There is no sign-up. A new player gets their Telegram username (or a generated
`player_xxxxxx`) and name. The referral bond is set on that first open, from the link's
`start_param`, and never changes.

**Admins.** There is no admin website. Sign-in needs two factors:

- *Possession:* the Telegram account bound to that admin. It is bound on the first
  successful sign-in, and only if its username matches the one a super admin registered.
- *Knowledge:* the master password, then the admin username, then the admin password
  (argon2id). These are typed into the bot chat, after a hidden command or the Admin card's
  **Start admin sign-in** button. The bot deletes each message on reading it. Failures get
  one generic answer, and five in a row lock that Telegram account out for an hour.

A successful sign-in returns a one-time ticket (5 minutes) on an **Open admin** button. The
Mini App exchanges it, together with its own `initData` for the same account, for an admin
bearer token. That token is held in memory only and lasts 8 hours, or 30 minutes idle.
Admins can change their own password. Super admins add, reset and disable admins.

*Forgotten passwords* (owner, 15 Dec; `admin/password-reset.ts`). Retired with the web app:
admins reset by email on the admin site (spec 4.1), and the bot button below now mints nothing
and points there (review E2E-4, WEB-10); a link minted before still completes, with the
authenticator code when the admin has one. As it was: under the master password
prompt the bot shows **Forgot a password?**. For the Telegram account bound to an active admin
not marked at risk, it sends a one-time **Reset password** button (15 minutes, 3 an hour). The
Mini App page needs that link and fresh `initData` from the same account; there the admin sets
a new admin password, and a super admin may also set a new master password. That master is
stored (argon2id) in `admin_master_secret` and replaces `ADMIN_MASTER_PASSWORD_HASH` from then on
(`masterHashOf()`, used by the bot, the browser sign-in and the Admin card). A reset signs out
every session and trusted device of that admin (a bot sign-in lockout is cleared only by a new
master), is refused where no master password exists at all, is audited and recorded
as a security event, and the bot tells the admin, the other super admins, and on a master change
every other admin. This makes the bound Telegram account alone enough to set new passwords: the
owner chose that, since the account is already trusted. Email and SMS resets need a sending
provider and are not built.

## 4. Money

- **Raffs** are whole numbers. Every movement is a row in the insert-only `ledger`, with the
  balance after it. `users.balance_cache` changes in the same statement, and the admin
  overview checks that the two always agree. Database triggers refuse UPDATE and DELETE on
  `ledger`, `audit_log` and `security_events`.
- **Rate.** An admin sets a base price of one Raff in naira (kobo) and a movement range
  (Settings > Rate and sales; 3% to 15% by default). Each clock hour gets one quote: a move
  inside the range, up or down from the base (never from the previous hour), drawn from a
  CSPRNG. It is stored with the hour as a unique key, so concurrent requests agree on it.
  The rate prices Raffs on the sales site (19 Oct; the Stars base before it is retired);
  raffle entries have a fixed Raffs price.
- **Purchases** arrive from the separate sales site through a signed relay
  (`http/relay.ts`, `@raffwin/relay`): HMAC-SHA256 over timestamp, operation and body, five
  minutes old at most, the old and new secret both accepted during a rotation. A credit is
  checked against the hourly quote it names and written once per payment reference
  (`purchases`, insert-only, unique reference) with its ledger row. See README, "Buying Raffs".
- **Vouchers** (`services/vouchers.ts`): batches approved by a second admin, codes issued once
  and stored as SHA-256 only, redeemed once under the code's row lock, five wrong codes an
  hour per player.
- **Entries.** One transaction locks the raffle row, then the player and their referrer in
  id order (so two entries can never wait on each other). It then checks status, deadline,
  stock, per-raffle and daily caps and the balance, assigns contiguous ticket numbers,
  writes the entry and its ledger row, and credits the referrer 10% (floored). Each
  confirmation carries an idempotency key, so a retried tap returns the same entry.
- **Referrals** pay in Raffs only, single level. Cancelling a raffle refunds every entry
  and reverses the referral credit on each.
- **Maker-checker.** A rate-base change, a balance adjustment or a raffle cancellation
  waits as a pending approval. It runs only when a different admin approves it, and the
  database itself refuses self-approval. A bulk adjustment (the same amount for up to 500
  players picked in Admin > Players, at most 10,000,000 Raffs in all) is one approval,
  applied to every player or none; a bulk debit never takes anyone below zero.
- **Money guard** (`services/guard.ts`, `@raffwin/shared` guard.ts). A raffle is published
  only if the entries it waits for (its threshold) pay for its prizes, their delivery and the
  margin (Settings > Money guard; 30% by default). Each entry is valued the cautious way: a
  Raff at the lowest price the sales site can sell it for (base, less the biggest hourly drop,
  over the biggest package bonus), less the payment fee (Paystack plus ₦50 on a typical
  purchase), 10% referrals and the share of Raffs given free (measured over 90 days, never
  below a floor). Publishing locks these numbers on the raffle (`raffles.plan`); players see
  the threshold, the fallback and the per-player cap (15% of the threshold). A sell-out raffle
  draws five minutes after its last entry; a dated one at its deadline. Below the threshold
  at the deadline it refunds everyone, or runs a consolation draw from the same seed: at most
  3 different players share the pool (what came in less the margin) as one big reward, two
  equal ones, or three of about 60% of what each spent. Raffs rewards are credited at once;
  airtime and data wait in `consolation_rewards` for an admin to send and mark as sent.
- **Promotions** (owner, 11 Dec). The guard warns; it does not have to block. A draft below its
  target shows `check.warning` (loss at the threshold and at the fewest entries a draw allows);
  a super admin (`raffles.promo`) publishes it with `POST /raffles/:id/open {promo: {reason}}`, or
  tells an open guarded raffle `POST /raffles/:id/draw-anyway`. Either sets `plan.promo`: the prizes
  are drawn whatever sells (still at least `minEntriesToDraw`, else refund), players are told, and
  it is never taken back. At the draw, `promoLoss` (prizes and delivery less what the entries brought
  in at the base price after fees, referrals and free Raffs) goes into `marketing_costs`
  (append-only) and Finance shows it as marketing, inside profit, never counted twice.
- **Photo look** (`@raffwin/shared` image-style.ts, `raffles.image_style`). The stored photo is never
  cropped: fit (whole or fill), zoom, focus point, spacing, backdrop, frame and card size are saved
  with the raffle and applied wherever the photo is drawn (`PrizeVisual`), so they can change at any
  time. Null means the whole photo, framed. A transparent upload starts as a cut-out (no frame,
  room around it). Admin money fields show naira beside Raffs at this hour's rate and the base
  (`GET /admin/v1/rate`).
- **Player tags and who may enter** (`@raffwin/shared` audience.ts, `player_tags`, `user_tags`,
  `raffles.audience`). Every player gets the built-in "Player" tag at sign-up; the built-in
  "No raffles" tag (and any tag marked "blocks entries") keeps its players out of every raffle.
  A raffle is open to everyone, or only to players with one of its `include` tags; `exclude` tags
  never may. The entry transaction checks it under the user lock (`NOT_ELIGIBLE`, 403); new-raffle
  and closing-soon bot messages go only to players who may enter. Tag names stay private unless
  the tag is marked public. Tickets already bought stay valid whatever changes later.
- **Entry rules** (`@raffwin/shared` entry-rules.ts, `entry_rules`, `raffles.audience.rules`).
  Named, reusable sets of conditions (raffle draws taken part in, raffles entered, at most N
  raffles, Raffs held, Raffs bought, account age, invited friends, verified phone, KYC, never
  won), each set matched "all" or "any". A raffle lists rule ids; every listed rule must be met.
  `measures()` in services/entry-rules.ts is the one SQL definition of each number: the entry
  check (`playerStats`, under the user lock) and the alerts and audience count (`rulesOkSql`)
  both use it, so they cannot disagree. Raffle counts leave out the raffle being entered.
  Editing a rule applies at once to every raffle that uses it; archiving hides it from new
  raffles only. Players see each condition with a tick and where they stand.
- **Winner rules** (owner, 11 Dec; `entry_rules.purpose = 'win'`, `raffles.audience.winRules`).
  Same conditions, a separate list. Anyone allowed in may enter; at the draw, `winnersAllowed()`
  measures every entrant once (this raffle left out of the counts) and `pickWinners()` passes
  over a ticket whose owner falls short exactly as it passes over one that has already won, so
  the order stays the seed's. Passed-over tickets are stored in `outcome.passed` and shown on
  the draw proof. Places past the last ticket that may win go unawarded ("Not won", no prize
  cost in Finance); with nobody eligible the raffle is refunded (`no_eligible_winner`). The
  consolation draw follows the same rule. Players see "Who can win" before entering.
- **Analytics** (owner, 12 Dec; `player_days`, `player_events`, admin tab, `analytics.read`).
  A visit starts when a player is seen after 30 quiet minutes (`noteUse()` on sign-in and on
  each authed request): +1 `player_days.visits` and an `open` event. The Mini App batches
  screens, raffle views, Enter-sheet opens, WhatsApp taps and invite shares to
  `POST /v1/events` (never `open`; 1,500 a player a day, the rest dropped). "Active" joins
  visits, entries, top-ups and streak claims, so activity, retention and money go back to
  launch; visits, screens and views only from the day this shipped. Lagos days throughout.
  Both tables are cleared by the Players reset and when a player is deleted for good.

## 5. Prize delivery (KYC)

Asked for only on the KYC page: the name to hand the prize to, the phone (taken from
Telegram's signed contact share, so it is the account's real number, one account per
phone), the state and city, and the nearest motor park. No street address is collected or
stored. Prizes are delivered to the motor park and collected there.

## 6. Live updates

The Mini App polls `GET /v1/live` every 4 seconds while it is on screen. The response is
small: each visible raffle's entry count, target, status and deadline, plus the player's
balance. The app merges counts in place, and fetches full data only when a raffle appears,
disappears or is drawn, or the balance moves. It backs off after failures and shows
"Live updates paused" after three in a row. It reloads everything when it comes back to the
foreground. A poll repairs a missed change within seconds, where a missed push would be lost.
Admin overview, approvals and raffles refresh themselves every 10 to 15 seconds.

## 7. Recording and audit

- **`security_events`:** every rejected login, forged or stale `initData`, reused refresh
  token, bad webhook secret, rate-limit trip, forbidden admin action, failed admin sign-in
  and suspected fraud (someone else's phone, self-referral). Each event has a severity, a
  category, a hashed IP and the action taken.
- **`audit_log`:** every admin request (reads included), every sign-in attempt and every
  change, with before and after values. Each row's hash covers its content and the previous
  row's hash, so altering or removing any row breaks the chain. Admin > Audit > Verify checks it.

## 8. Data model (main tables)

`users`, `sessions`, `initdata_uses`, `delivery_points`, `raffles`, `raffle_prizes`,
`entries`, `ledger`, `referral_earnings`, `rate_quotes`, `settings`, `approvals`,
`admin_users`, `admin_sessions`, `admin_login_flows`, `admin_tickets`, `audit_log`,
`security_events`. Migrations are in `apps/api/drizzle`; they only ever add, never drop.
(`addresses` is an unused table from an earlier design, kept rather than dropped.)

## 9. Hosting

One Linux server (Ubuntu 22.04, Apache 2.4, PostgreSQL 14, Node 22) runs both environments,
each with its own Linux user, database role, env file (mode 600), systemd service bound to
localhost, Apache vhost, Let's Encrypt certificate and nightly `pg_dump`. Details and
commands: `infra/runbook/SERVER-RUNBOOK-raffwin.md`.

## 10. Still to build

1. **Purchases: built 19 Oct** as a separate sales site with Paystack (apps/buy-api,
   apps/buy-web; README, "Buying Raffs"), not inside the Mini App. Still to build: taking
   Raffs back automatically after a Paystack refund or chargeback (today flagged to admins,
   settled by hand).
2. **Draws: built 19 Oct** (`services/draw.ts`, worker loop every 5 s). The seed is fixed
   and its SHA-256 published when a raffle opens. At the deadline, with at least
   `max(5, prizes)` tickets sold, one distinct ticket per place comes from the seed, the
   raffle id and the count (`DRAW_METHOD` in `@raffwin/shared`); fewer, and the raffle is
   cancelled and refunded. The seed is published with the winners, shown under "Check this
   draw". Still to build: a public verification page outside Telegram.
3. **Offsite backups** (a second location for the nightly dumps) and **analytics** (client
   events, dashboards, exports).
