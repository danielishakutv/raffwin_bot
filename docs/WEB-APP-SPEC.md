# Raffle Win as a web app: build specification

Decision of 17 Dec 2026 (owner): Raffle Win leaves Telegram. It becomes a standalone web
application and installable PWA. This document is the contract every part of the build
codes against. Where it and older docs disagree, this wins.

Hosts: players on `https://raffwin.com.ng/`, the admin on `https://super.raffwin.com.ng/`
(same build, same API under `/api`). The old Telegram bot stays only as a bridge for the
people who signed up there.

## 0. Ground rules

- Stack unchanged: Node 22, Express 5, PostgreSQL 14 (drizzle), React 19 + Vite + Tailwind 4.
- Additive only. No table, column or file is dropped. Files that retire are renamed
  `*.retired` (and excluded from builds), never deleted. Migrations are forward-only.
- No maker branding, no personal names, no server names or IP addresses in the repo.
- Conventions of the codebase hold: thin route handlers, zod bodies in `packages/shared`,
  `HttpError(code, sentence, fields?)`, `recordSecurityEvent` for refusals, `ctx.now()` for
  time, argon2id for passwords, sha256 for stored tokens, every admin write inside a
  transaction with `appendAudit`, never an empty `catch`, error text names cause and action.
- Secrets (passwords, codes, tokens, provider keys) never appear in URLs, logs or audit
  rows. Add `password`, `newPassword`, `code`, `otp`, `secret*`, `apiKey`, `token` to the
  pino redact list.
- Plain English copy, no em dashes, no emoji in code or UI text. "Raffs" is the currency.
- Every new server behaviour ships with vitest tests against real PostgreSQL in
  `apps/api/test`. The full suite must stay green.

## 1. Accounts and sessions (players)

### 1.1 Identity
A player signs in with **phone or email, plus a password**. Phone numbers are Nigerian,
stored E.164 (`normalizeNigerianPhone`). Emails are stored trimmed and lower-case, and
only in their plain form (`EMAIL_RE` in `validation.ts`, the one rule for every email):
an unquoted ASCII local part, an ASCII domain with an alphabetic TLD, no trailing dot.
Other ways of writing the same mailbox (`"ada"@example.com`, `ada@example.com.`,
`ada@bücher.de` beside `ada@xn--bcher-kva.de`) are refused, never converted, so the unique
index on `lower(email)` sees one text per mailbox and one account per person holds.
`users.email` and `users.phone` only ever hold **verified** values (existing unverified
emails move to `users.email_unverified` in the migration).

### 1.2 Sessions
The existing pair stays: a 15 minute HS256 access token sent as `Authorization: Bearer`,
and a 30 day rotating refresh token. Changes:

- The refresh token lives in an **httpOnly cookie** `rw_rt`
  (`HttpOnly; Secure; SameSite=Strict; Path=/`; `Secure` is dropped only when
  `NODE_ENV` is development or test). It is never returned in a JSON body and never read
  from one.
- `POST /v1/auth/refresh` and `POST /v1/auth/logout` read the cookie. Both require the
  header `X-Raffwin: 1` (a cross-site form cannot set it) and, when an `Origin` header is
  present, that it is in `CORS_ORIGINS`. Refusal: 403 `FORBIDDEN`, security event
  `csrf_refused`.
- Rotation grace: presenting a token that was rotated **less than 30 seconds ago** is not
  theft. The server returns a fresh access token for the successor session and sets no
  cookie. Older reuse still revokes the family (`refresh_reused`).
- All state-changing player routes keep using the bearer token, so they need no CSRF token.
- Auth responses have the shape `AuthSession = { accessToken, accessTokenExpiresAt }` plus
  `Set-Cookie`.

### 1.3 One-time codes (`auth_challenges`)
6 digits, valid 10 minutes, 5 wrong tries kill the challenge, stored as
`sha256("<challengeId>:<code>")`, compared timing-safe. Resend after 60 s, at most 3 sends
per challenge. Database-backed limits (count rows, under an advisory lock on the
destination): 3 challenges per destination per hour, 8 per day; 10 per IP hash per hour;
and a global SMS cap per day from setting `auth.sms_daily_cap` (default 500) that raises an
admin alert when hit. Limits answer 429 `RATE_LIMITED` with a sentence saying when to try
again.

Delivery is through `ctx.channels.sms` or `ctx.channels.email` (section 3). If the
channel's provider is not configured the route answers 409 `NOT_READY`
("Phone sign-up is not available right now. Use your email instead." and the reverse).
`GET /v1/public/config` tells the client which channels work.

Outside production (`NODE_ENV` development, test or staging) **and** only when the
provider is not configured, the challenge response carries `devCode` so the flow can be
exercised. Production never returns it.

### 1.4 Routes (all under `/v1`, strict limiter 20/min/IP on `/v1/auth`)

| Route | Body | Result |
|---|---|---|
| `GET /public/config` | | `{ signup: { phone: bool, email: bool }, topup: { enabled: bool }, env, botUsername: string or null }` (cache 30 s) |
| `POST /auth/signup/start` | `{ identifier, password, fullName, ref? }` | `Challenge` |
| `POST /auth/signup/verify` | `{ challengeId, code }` | `AuthSession & { claimed: boolean }` |
| `POST /auth/code/resend` | `{ challengeId }` | `Challenge` |
| `POST /auth/login` | `{ identifier, password }` | `AuthSession` |
| `POST /auth/reset/start` | `{ identifier }` | `Challenge` (always, see below) |
| `POST /auth/reset/verify` | `{ challengeId, code, password }` | `AuthSession` |
| `POST /auth/claim/check` | `{ token }` | `{ name, maskedPhone: string or null, needsContact: boolean, balance: number }` |
| `POST /auth/claim/complete` | `{ token, password, identifier? }` | `AuthSession` or `Challenge` (when a contact must be verified first) |
| `POST /auth/telegram` | `{ initData }` | `AuthSession & { needsPassword: boolean }` (legacy accounts only, section 1.7) |
| `POST /auth/refresh` | cookie | `AuthSession` |
| `POST /auth/logout` | cookie + bearer | 204, clears the cookie |
| `POST /account/contact/start` (authed) | `{ identifier }` | `Challenge` (add or change phone or email) |
| `POST /account/contact/verify` (authed) | `{ challengeId, code }` | `Profile` |
| `POST /account/password` (authed) | `{ current, next }` | 204; other sessions revoked |
| `GET /account/sessions` (authed) | | list of this player's live sessions (device label, last used, current) |
| `POST /account/sessions/:id/revoke` (authed) | | 204 |

`Challenge = { challengeId, channel: 'sms' | 'email', sentTo: masked, expiresAt, resendAt, devCode? }`.

Passwords: 8 to 200 characters, must not equal the identifier, checked against a short
list of the most common passwords (ship a list of about 200). Hashing uses the existing
`hashPassword`. `identifier` is parsed as an email when it contains `@`, otherwise as a
Nigerian phone; anything else is `INVALID_INPUT` with a field message.

**Sign-up.** `start` stores the argon2 hash of the password, the name and the referral
code in the challenge payload and sends the code. `verify` creates the account in one
transaction: generated username `player_xxxxxx`, `full_name`, `referral_code`,
referrer from `ref` (same rules as today: bound once, never self), `signed_up_at`,
`signup_channel`, the verified contact, default tags, then a session. The referrer is told
as today.

**No account enumeration.** `signup/start` and `reset/start` answer the same way whether
or not the identifier is known:
- sign-up for an identifier that already has a password: the message sent says
  "You already have a Raffle Win account. Sign in, or reset your password." and no valid
  code exists for that challenge;
- reset for an unknown identifier: nothing is sent, the same `Challenge` shape comes back
  (channel and mask derived from the input), and no code will ever verify.
`login` failures always say "Those details are not right." Five wrong passwords for one
account inside 15 minutes lock it for 15 minutes (`login_locked_until`); the lock answers
the same sentence plus "Try again in N minutes, or reset your password." only when the
password given is actually correct or the account is locked (never reveal by timing: always
run one argon2 verify, with a dummy hash for unknown accounts).

### 1.5 People who joined on Telegram (the 39 legacy accounts)
A legacy account is a `users` row with `telegram_id` set and `password_hash` null. Its
balance, entries, referrals and history stay on that row. Three ways in, all ending with a
password on the same row and `claimed_at` set:

1. **Same phone.** `signup/start` or `reset/start` with the phone on record. After the
   code verifies, the password is set on the existing row (`claimed: true`). The name typed
   at sign-up does not overwrite the stored one.
2. **Link from the old bot.** The bot (and the admin broadcast "Telegram: account link")
   sends `https://<app>/claim?t=<token>`: one use, 14 days, stored hashed in
   `account_claim_tokens`. `claim/check` shows whose account it is; `claim/complete` sets
   the password. If the account has no verified phone or email, `identifier` is required
   and a code is sent to it first (challenge purpose `claim_contact`); the claim finishes in
   `signup/verify`.
3. **Opened inside Telegram.** When the page is opened with `#tgWebAppData=...` the client
   posts it to `/auth/telegram`. For an existing account this signs in at once and returns
   `needsPassword: true` until a password is set; the app then asks for a password
   (`POST /account/password/first` `{ password, identifier? }`, same contact rule as above).
   For an unknown Telegram user it answers 401 `AUTH_INVALID`
   ("Create your Raffle Win account to continue.") and creates nothing.

Config `TELEGRAM_LOGIN` = `legacy` (default: existing accounts only) | `off` | `full`
(old behaviour, used only by tests that still need it).

### 1.6 Profile changes
`PATCH /v1/profile` no longer accepts `email`. Phone and email change only through
`/account/contact/*`. `PUT /v1/phone` and `contactProof` in `PUT /v1/kyc` stay accepted for
old clients but the web client never sends them; KYC needs a verified phone on the account.
`Profile` gains `emailVerified`, `phoneVerified`, `hasPassword`, `signupChannel`.
`Profile.isAdmin` is false for accounts without a Telegram id; the player app no longer
shows an Admin card (the admin lives on its own host).

### 1.7 Referrals on the web
Link: `https://<app>/r/<code>`. The client stores the code (localStorage, 30 days) and
sends it as `ref` at sign-up. `referralLink(publicAppUrl, code)` replaces the bot form.
Share uses `navigator.share` with a copy fallback. The old `t.me/...?start=ref_` links keep
working through the bot, which answers with the web link carrying the same code.

## 2. Buying Raffs inside the app (Paystack)

Ported from the sales site, minus the relay. The sales site keeps running untouched.

- `GET /v1/topup/options` (authed): `{ enabled, needsEmail, rate: { nairaPerRaff, validUntil }, packages: [{ naira, bonusPercent, label }], minNaira, maxNaira, methods: ['transfer','card','other'] }`.
  `enabled` is false when Paystack is not configured or feature `topup` is off.
  `needsEmail` is true while the player has no confirmed email (8.2.9): the screen asks
  for one before Pay, and `POST /v1/topup` answers 409 `EMAIL_REQUIRED` meanwhile.
- `POST /v1/topup` (authed) `{ naira, method: 'transfer' | 'card' | 'other', idempotencyKey }`
  → 201 `{ reference, authorizationUrl, naira, raffs, bonusRaffs, payBy }`.
  Server-side: whole naira between min and max; this hour's quote; `raffs = floor(naira / price)`;
  bonus only when `naira` equals a package amount exactly (bonus percent from the package,
  capped at 15); reference `RAFF-<32 upper-case hex>` (orders made before migration 0029
  carry the first form `rw_<32 lower-case hex>`, never made again but still ours); Paystack `POST /transaction/initialize` with
  `amount` in kobo, `email` (the player's own confirmed email, never a made-up one;
  see 8.2.9), `reference`,
  `callback_url = <PUBLIC_APP_URL>wallet/topup/done`, `channels`
  (`transfer` → `['bank_transfer']`, `card` → `['card']`, `other` → omitted) and
  `metadata { userId, orderId }`. Idempotent on `(user_id, idempotency_key)`: a repeat
  returns the same order. At most 5 unpaid orders per player per hour.
- `GET /v1/topup/:reference` (authed, own orders only) → `{ status, naira, raffs, bonusRaffs, creditedAt, message }`.
  While `pending` it re-checks with Paystack at most once every 5 s per order.
- `POST /paystack/webhook` (public, raw body, mounted before the JSON parser):
  verifies `x-paystack-signature` (HMAC-SHA512 of the raw body with the secret key,
  timing-safe), stores the event once (`payment_events.payload_hash` unique), ignores
  every reference that is not exactly `RAFF-<32 upper-case hex>` or `rw_<32 lower-case hex>`,
  and settles `charge.success`. Always answers 200
  once the signature is good.
- **Settle** (one function, used by webhook, status check and the reconcile loop): fetch
  `GET /transaction/verify/:reference`; under a row lock on the order require
  status `success`, currency NGN, `amount` equal to the order's kobo, metadata matching;
  then in **one transaction** mark the order paid, insert the `purchases` row and post the
  ledger credit (base as type `purchase`, bonus as type `bonus`, exactly as `creditPurchase`
  does today), and queue the player's `purchase` notification. A payment that arrives after
  the 2 hour credit window, or with a different amount, is **flagged** (`flag_reason`), not
  credited, and raises an admin alert; an admin with `payments.manage` resolves it
  (credit at today's rate, or mark refunded outside) with a reason.
- Reconcile loop (every 60 s, advisory-locked like the other loops): verify orders that
  have been `pending` for over 60 s (at most 20 per pass, oldest check first), mark
  `abandoned` after 24 h without payment. No money logic lives outside `settle`.
- Paystack fees are absorbed (the player pays exactly the quoted naira). `fees_kobo` from
  the verify response is stored for Finance.
- Admin: `GET /admin/v1/payments` (`payments.read`, paged, filter by status),
  `GET /admin/v1/payments/:id`, `POST /admin/v1/payments/:id/recheck`,
  `POST /admin/v1/payments/:id/resolve` (`payments.manage`). Finance "cash" already reads
  `purchases`, so in-app sales appear there with no change; add Paystack fees to the report.

## 3. Messaging: channels, providers, inbox, broadcasts

### 3.1 Channels
`AppContext.channels: { telegram?: TelegramSender; sms?: SmsSender; email?: EmailSender }`
(tests assign fakes, as they do `sendTelegram` today; `ctx.sendTelegram` remains as an alias).
Senders resolve their provider settings from the `integrations` table at send time through
a 30 s cache, so saving a token in the admin takes effect without a restart.

```ts
interface SmsSender { send(to: string, text: string, opts?: { purpose: string }): Promise<{ providerId: string | null; units: number }> }
interface EmailSender { send(msg: { to: string; toName?: string; subject: string; text: string; html: string; purpose: string }): Promise<{ providerId: string | null }> }
```

Errors are classified: `ProviderError { kind: 'not_configured' | 'rejected' | 'unreachable' | 'rate_limited' | 'bad_destination', message }`.
Every provider call has a 15 s timeout. Each send outside the player outbox (codes, admin
alerts, tests) is recorded in `outbound_messages` (code digits replaced by `••••••`).

### 3.2 Providers and where their keys live
`integrations` table: `key` (`paystack` | `termii` | `zeptomail`), `config` jsonb (not
secret), `secrets_enc` (AES-256-GCM via `lib/admin-crypto.ts` with `ADMIN_DATA_KEY`),
`secret_hints` (last 4 characters per secret), `enabled`, test results. `ADMIN_DATA_KEY`
becomes **required** when `NODE_ENV` is staging or production.

- **Termii (SMS).** Config: `baseUrl` (default `https://v3.api.termii.com`; the owner's
  dashboard shows the account's own base URL), `senderId` (default `N-Alert`), `channel`
  (default `dnd`). Secret: `apiKey`. Send: `POST {baseUrl}/api/sms/send` JSON
  `{ api_key, to: "234XXXXXXXXXX" (no plus), from: senderId, sms, type: "plain", channel }`.
  Balance for the test button: `GET {baseUrl}/api/get-balance?api_key=`.
  Units: GSM-7 text 160 chars for one page, 153 per page beyond; any non-GSM character
  makes it 70 / 67. The composer shows pages and total units before sending.
- **ZeptoMail (email).** Config: `host` (default `api.zeptomail.com`), `fromAddress`,
  `fromName` (default `Raffle Win`), `replyTo?`. Secret: `token` (the "Send Mail" token; the
  value is sent as `Authorization: Zoho-enczapikey <token>`, and a pasted value that already
  starts with `Zoho-enczapikey ` is accepted). Send: `POST https://{host}/v1.1/email` JSON
  `{ from: { address, name }, to: [{ email_address: { address, name } }], subject, htmlbody, textbody, reply_to? }`.
- **Paystack.** Secrets: `secretKey` (`sk_live_...` or `sk_test_...`). Config: `publicKey`
  (kept for later use), `mode` derived from the key prefix and shown in the admin. Test
  button: `GET https://api.paystack.co/balance`.

Admin routes (`integrations.manage`, super admin only by default; every write audited as
"integration.update" with the **names** of changed fields only, plus a high-severity
security event):
`GET /admin/v1/integrations` → for each provider `{ key, enabled, config, secrets: { <name>: { set: boolean, hint: string | null } }, lastTest }`;
`PUT /admin/v1/integrations/:key` `{ config?, secrets?, enabled? }` (an empty string leaves
a secret unchanged; `null` clears it); `POST /admin/v1/integrations/:key/test`
`{ to? }` (Termii: sends a test SMS to `to`; ZeptoMail: a test email to `to`; Paystack:
reads the balance) → `{ ok, message }`. Secrets are never returned by any route.

### 3.3 The player outbox becomes multi-channel
`notifications` gains `channel` (`telegram` | `inapp` | `sms` | `email`), `destination`,
`title`, `link`, `provider_message_id`, `read_at`; `telegram_id` becomes nullable; the
dedupe key becomes unique per `(user_id, channel, dedupe_key)`.

`enqueue(db, { userId, kind, text, title?, buttons?, link?, ... })` no longer takes a
Telegram id. It writes **one row per channel the player can be reached on** according to
the routing table below, resolved in the same statement from the user row:

- `inapp`: always (stored already `sent`; this is the inbox).
- `telegram`: when the bot is configured, the user has `telegram_id`, has not blocked the
  bot and has **not yet set a password**. Once a legacy player claims the account,
  Telegram messages stop.
- `email`: when the user has a verified email and the kind is allowed for email
  (setting `messaging.email_kinds`, default: `raffle_won, purchase, credit, transfer,
  raffle_cancelled, raffle_soon, raffle_drawn, announcement`; marketing kinds also need
  `contact_email` on).
- `sms`: when the user has a verified phone and the kind is in `messaging.sms_kinds`
  (default: `raffle_won` only, because every SMS costs money).

Stored text stays the existing Telegram HTML. `renderFor(channel, { title, html, buttons, link })`
turns it into: plain text plus one link for SMS (max 3 pages); subject + HTML + text for
email, in one shared responsive template (dark header with the wordmark, body, one button,
footer line with the app address and "You get this because you have a Raffle Win account");
plain text + in-app path for the inbox. Buttons that were `webApp` URLs become ordinary
links; for the inbox the link is the in-app path.

The sender loop dispatches by channel with separate pacing (Telegram as today; SMS 5 per
second; email 10 per second), separate pause keys and its own error classification per
channel (`bad_destination` marks the row `failed` with no retry; `rate_limited` and
`unreachable` retry with back-off up to 5 attempts; an `unreachable` whose request went out
and whose answer was lost, a timeout or a connection or body cut off, is retried only after a
first attempt and otherwise failed as "may have been delivered", because Termii and ZeptoMail
take no idempotency key and each resend can be another paid copy).

### 3.4 Inbox
`GET /v1/inbox?cursor=` (authed) → page of `{ id, kind, title, body, link, createdAt, readAt }`
plus `unread`; `POST /v1/inbox/read` `{ ids?: string[] }` (none = all). `GET /v1/live`
includes `unreadInbox` so the bell updates with the existing poll.

### 3.5 Broadcasts
`POST /admin/v1/broadcasts` body gains `channels: ('inapp' | 'telegram' | 'sms' | 'email')[]`
(at least one), `smsText?` (required when `sms` is chosen, max 459 chars), `emailSubject?`
(required when `email` is chosen). Audiences gain `{ type: 'telegram_unclaimed' }` (legacy
players who have not set a password yet) and `{ type: 'has_balance' }`.
New `POST /admin/v1/broadcasts/preview` (same body) → `{ recipients: { inapp, telegram, sms, email }, sms: { pages, units }, warnings: string[] }`
(warnings name a channel whose provider is not configured, and SMS cost).
A broadcast with `telegram` and audience `telegram_unclaimed` may set `claimLink: true`:
each message then carries that player's own one-time account link.
The explicit Telegram channel of a broadcast reaches every legacy player with a Telegram
id who has not blocked the bot, claimed or not (it is the owner's "Telegram old users"
channel); automatic notifications follow 3.3.
The test send goes to the admin's own phone or email (fields on the request).

### 3.6 The old bot
With a bot token configured the bot answers every command with the move notice: "Raffle Win
now lives on the web" + a URL button to the player's own claim link (or the sign-up page
with the referral code for `/start ref_<code>` from a stranger). `/phone`, the hidden admin
command and the contact handler are retired (handlers kept in `*.retired` form are not
needed; simply stop registering them). `BOT_TOKEN` becomes optional; without it nothing
Telegram is mounted.

### 3.7 Admin alerts
`admin_alerts` table + `raiseAdminAlert(tx, { kind, severity, title, body, data })`:
shown at the top of the admin Overview (acknowledge with a note) and emailed to admins
whose role holds `alerts.receive` and who have a verified email (through
`outbound_messages`). Used for flagged payments, the SMS daily cap, provider failures
(5 in a row), and at-risk decisions.

## 4. Admin

### 4.1 Sign-in without Telegram
The desktop form stays: master password, username, password. The second step depends on
what the admin has, strongest first:
1. authenticator app (TOTP) when enrolled: 6-digit code, replay-protected by
   `totp_last_step`; ten single-use recovery codes are issued at enrolment (stored hashed);
2. otherwise a 6-digit code by email to the admin's email when ZeptoMail is configured;
3. otherwise, while the bot is still configured and the admin is bound to a Telegram
   account, the code by Telegram exactly as today (lets the current owner in on day one);
4. otherwise (a brand-new deployment with nothing configured) the challenge answers
   `method: 'enrol'`: the three secrets were right and no second factor exists yet, so the
   admin must enrol an authenticator now to finish signing in.
`POST /auth/web/start` returns `{ challengeId, expiresAt, method: 'totp' | 'email' | 'telegram' | 'enrol', sentTo?, enrol?: { secret, otpauthUri } }`;
`POST /auth/web/verify` accepts `{ challengeId, code, rememberDevice, recoveryCode? }`.
After any sign-in without TOTP the admin UI shows a blocking card "Protect this account with
an authenticator app" (dismissible three times, then required).
`GET/POST /me/totp/start`, `POST /me/totp/confirm` `{ code }` → recovery codes once,
`POST /me/totp/disable` `{ password, code }`.
Existing limits, locks, trusted browsers and audit stay. All Telegram-only paths (ticket,
resume, Telegram device) keep working while a bot token exists and are not offered in the UI.

Password reset: `POST /auth/reset/request` `{ username }` (always 200) emails a one-time
link (15 minutes) to the admin's email; `POST /auth/reset/complete` `{ token, password, master? , totp? }`
(a super admin may set a new master password only with a valid TOTP code).
Creating an admin requires `email`; `telegramUsername` becomes optional. The CLI
`create-admin` takes `--email`.

### 4.2 Roles and permissions
Permissions stay a code-defined catalogue (`PERMISSIONS`), now with a label, a group and a
one-line description each (for the editor). New permissions: `roles.manage`,
`integrations.manage`, `payments.read`, `payments.manage`, `books.read`, `books.write`,
`alerts.receive`.
Roles move to the database: `admin_roles(key, name, description, permissions jsonb, is_system, archived_at, ...)`,
seeded with the five current roles and their current permissions (finance also gets
`payments.read`, `books.read`, `books.write`, `alerts.receive`).
`super_admin` is the system role: it always holds every permission, cannot be edited,
renamed or archived, and code that today compares `role === 'super_admin'` keeps doing so.
`requireAdmin` loads the role's permissions with the admin (cache 10 s, invalidated on any
role write); `can(caller, permission)` replaces `can(role, permission)`.
Routes (`roles.manage`): `GET /roles` (with the permission catalogue and member counts),
`POST /roles` `{ name, description, permissions }` (key = slug of the name, unique),
`PUT /roles/:key`, `POST /roles/:key/archive` (refused while admins hold it),
`PUT /admins/:id/role` `{ role, reason }`.
Guards: nobody changes their own role; the last active super admin cannot be disabled,
demoted or archived; a role cannot be given a permission the editor does not hold;
every write is audited with before/after and raises a security event `admin_role_changed`.

### 4.3 Books: money outside the platform
For what is received or spent outside Raffle Win (bank accounts, Paystack settlements,
cash, crypto wallets, suppliers).
`book_accounts(id, name, kind: bank | cash | wallet | processor | other, currency 'NGN', opening_balance_kobo, note, archived_at, ...)`,
`book_entries(id, account_id, direction: in | out, amount_kobo > 0, category, occurred_on date, counterparty, note, reference, raffle_id?, transfer_group_id?, created_by_admin_id, created_at, voided_at, voided_by_admin_id, void_reason)`.
Entries are never edited or deleted: a mistake is voided with a reason and entered again
(DB trigger refuses DELETE and any UPDATE other than the void columns).
A transfer between two accounts is two entries sharing `transfer_group_id`.
Categories (text, validated against a list in shared): `sales_settlement`, `owner_funding`,
`prize_purchase`, `delivery`, `marketing`, `fees`, `salaries`, `operations`, `tax`,
`withdrawal`, `transfer`, `other`.
Routes: `GET /books/accounts` (with running balance = opening + in - out, not voided),
`POST /books/accounts`, `PUT /books/accounts/:id`, `POST /books/accounts/:id/archive`
(`books.write`); `GET /books/entries?account=&from=&to=&direction=&category=&cursor=`
(`books.read`), `POST /books/entries`, `POST /books/transfers`
`{ fromAccountId, toAccountId, amountNaira, occurredOn, note }`,
`POST /books/entries/:id/void` `{ reason }` (`books.write`);
`GET /books/summary?from=&to=` → totals in, out, by category, by account;
`GET /books/export.csv?from=&to=` (`books.read`).
Finance shows a panel "Outside the platform" from the summary. The existing
`finance_expenses` (costs counted in profit) are untouched; the Books screen says in one
line how the two differ.

## 5. The web client

### 5.1 Shell
- `index.html` loads no third-party script. `TelegramGate` and `services/telegram.ts`
  retire; a thin `services/platform.ts` keeps the calls the app used
  (`haptic` → `navigator.vibrate` where it exists, `share`, `openExternal`, `copy`).
- `BrowserRouter`. Old `#/path` links are rewritten to `/path` at boot before the router
  mounts. The admin renders when the host is the admin host or the path starts with `/admin`.
- The in-browser mock API retires (`mock.ts`, `db.ts`, `data/seed.ts` → `*.retired`,
  excluded from tsconfig and eslint); development talks to the real API through the Vite
  proxy (`/api` → `http://127.0.0.1:3100`, prefix stripped).
- `api/session.ts`: access token in memory; refresh with `credentials: 'same-origin'`,
  header `X-Raffwin: 1`, single-flight inside the tab and a `navigator.locks` lock named
  `raffwin-refresh` across tabs (fallback: the in-tab single flight); a localStorage flag
  `raffwin.signed_in` says whether a refresh is worth trying; when refresh is refused the
  store goes to the signed-out state and the router shows sign-in (keeping the page the
  person wanted in `?next=`).
- Signed-out routes: `/` (landing), `/signin`, `/signup`, `/verify`, `/reset`, `/claim`,
  `/r/:code` (stores the code, goes to `/signup`), `/raffles` and `/raffles/:id` in a
  read-only public form fed by `GET /v1/public/raffles` and `/v1/public/raffles/:id`
  (same card data as the signed-in list, no personal fields; cached 5 s server-side).
  Signed-in routes as today plus `/wallet/topup`, `/wallet/topup/done`, `/inbox`,
  `/profile/security`.
- Landing: fast, one screen: wordmark, one sentence on what Raffle Win is, the open raffles
  (live from the public endpoint), "Create account" and "Sign in". No marketing filler.
- The visual identity is unchanged (dark "arcade meets fintech", Bricolage Grotesque +
  Manrope, grape to magenta gradient, sun yellow coin). New screens use the existing
  primitives (`BouncyButton`, `Field`, `Input`, sheets, toasts). On screens 1024px and
  wider the player app stays a centred 520px column over the Orbs background.
- Forms: one column, labels above fields, `inputmode`, `autocomplete`
  (`username`, `current-password`, `new-password`, `one-time-code`, `tel`, `email`), a
  show/hide control on passwords, errors under the field they belong to, the code field
  accepts a paste of 6 digits and submits by itself, WebOTP is not used. Buttons show
  progress and cannot be pressed twice. Every screen works with the keyboard alone and has
  visible focus; contrast meets WCAG AA.
- All copy that says Telegram, bot or Mini App is rewritten. The two exceptions are the
  claim screens and the Telegram channel in the admin.

### 5.2 PWA
`vite-plugin-pwa` (generateSW): precache the shell, hashed assets and fonts;
`navigateFallback: '/index.html'` with a denylist for `/api/`; `/api/**` is never cached
(`NetworkOnly`); `/api/v1/media/**` is `CacheFirst` (30 days, 200 entries).
`registerType: 'prompt'`: when a new version is waiting, a toast "A new version is ready"
with "Refresh". Manifest: name "Raffle Win", short name "Raffle Win", `display: standalone`,
`start_url: '/?source=pwa'`, `scope: '/'`, `theme_color` and `background_color` `#140c33`,
icons 192, 512 and maskable 512 generated from the existing logo mark, plus
`apple-touch-icon` 180 and the iOS meta tags. An "Install the app" card in Profile:
uses `beforeinstallprompt` where it exists; on iOS Safari it shows the two-step
"Share, then Add to Home Screen" sheet; hidden once installed (`display-mode: standalone`).
An offline banner appears when `navigator.onLine` is false or the live poll fails twice.

### 5.3 Wallet top-up
`/wallet/topup`: this hour's rate with its countdown; package tiles from the server
(amount, Raffs you get, bonus line, tag) and "Other amount" with a live "You get N Raffs"
line and min/max messages; then "How do you want to pay?": Bank transfer, Card, Other
ways; one "Pay ₦X" button → `POST /v1/topup` → `location.assign(authorizationUrl)`.
When `needsEmail` is true, "Confirm your email" takes the Pay button's place (once per
account, 8.2.9): email field, the account password, "Send code", the 6-digit code
(resend timer, wrong and expired code, `CONTACT_IN_USE` said after the code, as in
Settings), then "Confirm and pay ₦X": the options are read again and the payment starts
with the amount and way to pay already chosen (if a new hour changed the price
meanwhile, the player sees the new amount and presses Pay). A player with a confirmed
email never sees the step.
`/wallet/topup/done?reference=`: polls `GET /v1/topup/:reference` every 3 s for up to
3 minutes; states: confirming, credited (coin burst, new balance, "Back to raffles"),
taking longer than usual (explains that the Raffs arrive by themselves once the bank
confirms, with the reference to quote), failed or abandoned ("No money was taken" + try
again). The Wallet page gets a primary "Add Raffs" button; "not enough Raffs" in the entry
sheet leads here. When `enabled` is false the button is hidden and the voucher path stays.

### 5.4 Other player screens
Inbox (bell with unread dot in the header; list; tapping follows the link),
Profile > Security (phone and email with verified ticks and add/change flows using the
code screen, change password, signed-in devices with "Sign out", "Sign out everywhere"),
KYC without Telegram contact sharing, referrals with web links and native share.

### 5.5 Admin client
Always browser mode. Sign-in form + second step per 4.1; "Forgot password?" by email;
authenticator enrolment with QR (generate the QR locally, no network), recovery codes
shown once with copy/download.
Settings gets a sub-navigation: Money / Integrations / Roles / My account / Danger zone.
- **Integrations**: one card each for Paystack, Termii, ZeptoMail: status pill
  (Not set, Set, Working, Failing with the last message), password-style inputs that
  show "Set, ends in 4f2a" and never the value, non-secret fields, Save, "Send test".
  The Paystack card shows the webhook address to register
  (`https://<player host>/api/paystack/webhook`) with a copy button.
- **Roles**: list of roles with member counts; editor with permissions grouped and
  described; assign role on the Admins tab.
- Messages > Announcements: channel checkboxes (In app, Telegram old users, SMS, Email)
  each with its recipient count from the preview, an SMS box with character, page and unit
  counters, an email subject, audience picker with the two new audiences, "Include each
  person's account link" for the Telegram channel, test send, and a confirm sheet that
  repeats the counts and the SMS units.
- **Payments** tab (`payments.read`): orders with status filters, detail, recheck, resolve.
- **Books** tab (`books.read`): accounts with balances, entries with filters, add money in,
  money out, transfer, void, CSV export.
- Overview shows open admin alerts first.

## 6. Security headers and serving (applied at deploy, per host)
`Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'self'; form-action 'self'; object-src 'none'; frame-ancestors 'self' https://web.telegram.org`
(the admin host uses `frame-ancestors 'none'`), `Strict-Transport-Security: max-age=31536000`,
`X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`,
`Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(self)`.
`FallbackResource /index.html` for the SPA; `sw.js`, `manifest.webmanifest` and
`index.html` are `no-cache`; `/assets/*` immutable.

## 7. Work packages and file ownership

Shared files are written once, by the foundation package, and then only read:
`apps/api/src/db/schema.ts`, `apps/api/drizzle/**`, `apps/api/src/config.ts`,
`apps/api/src/context.ts`, `apps/api/src/app.ts`, `apps/api/src/server.ts`,
`apps/api/src/http/routes.ts`, `apps/api/src/admin/routes.ts`,
`apps/api/src/services/worker.ts`, `apps/api/test/helpers.ts`, `apps/api/test/fixtures.ts`,
`packages/shared/src/errors.ts`, `packages/shared/package.json`,
`apps/api/src/lib/http-error.ts`. A later package that needs a change in one of them
reports it instead of making it, unless its brief says otherwise.

| Package | Owns |
|---|---|
| F foundation | everything listed above; migration `0028_m23_web_platform`; `services/integrations.ts`; `lib/channels.ts` (types + fakes); `services/admin-alerts.ts`; stubs for every router and loop below, already mounted; the complete shared contract files `packages/shared/src/{web-auth,topup,messaging,admin-web}.ts`; the `telegram_id` nullable ripple; `docs/WEB-APP-SCHEMA.md` |
| A1 player auth | `apps/api/src/services/web-auth/**`, `apps/api/src/http/routes-auth.ts`, `apps/api/src/http/routes-account.ts`, `apps/api/src/http/routes-public.ts`, their tests |
| A2 messaging | `apps/api/src/providers/{termii,zeptomail}.ts`, `apps/api/src/services/notify.ts`, `apps/api/src/services/messaging/**`, `apps/api/src/admin/messages.ts`, `apps/api/src/admin/routes-integrations.ts`, `apps/api/src/admin/routes-broadcasts.ts`, `apps/api/src/http/routes-inbox.ts`, `apps/api/src/bot/**`, `apps/api/src/cli/setup-bot.ts`, their tests |
| A3 payments | `apps/api/src/providers/paystack.ts`, `apps/api/src/services/topup/**`, `apps/api/src/http/routes-topup.ts`, `apps/api/src/http/paystack-webhook.ts`, `apps/api/src/admin/routes-payments.ts`, `apps/api/src/admin/payments.ts`, their tests |
| A4 admin | `apps/api/src/admin/{permissions,session,web-login,password-reset,admins,roles,books,totp}.ts`, `apps/api/src/admin/routes-roles.ts`, `apps/api/src/admin/routes-books.ts`, `apps/api/src/admin/routes-admin-auth.ts`, `apps/api/src/cli/create-admin.ts`, their tests |
| W1 web shell and auth | `apps/miniapp/{index.html,vite.config.ts,package.json,public/**}`, `apps/miniapp/src/{main.tsx,app/**,api/**,services/**,store/**,hooks/**,components/**,styles/**}`, `apps/miniapp/src/features/{auth,landing,splash,onboarding,phone}/**` |
| W2 player features | `apps/miniapp/src/features/{wallet,inbox,profile,kyc,referrals,dashboard,raffles}/**` (after W1, same tree) |
| W3 admin client | `apps/miniapp/src/features/admin/**` |

## 8. Amendments after review (17 Dec). These OVERRIDE anything above that disagrees.

### 8.1 Accounts and sessions
1. **Limiters.** The strict 20/min/IP limiter covers signup, login, reset, claim and code
   routes only. `/v1/auth/refresh` and `/v1/auth/logout` use the 300/min limiter.
2. **Origin check** on refresh and logout passes when `Origin` equals the origin of
   `PUBLIC_APP_URL`, the request's own host (`Host` header, https), or an entry of
   `CORS_ORIGINS`.
3. **Rotation.** A rotated refresh token whose successor session has never authenticated a
   request (`sessions.last_used_at` is null; `requireAuth` sets it on first use) is a lost
   response, not theft: revoke the unused successor and rotate the presented token again,
   setting the new cookie. If the successor has been used: under 30 seconds, return an access
   token for it and set no cookie; older, revoke the family (`refresh_reused`).
4. **Client.** Only 401 `AUTH_INVALID` or `AUTH_EXPIRED` from refresh signs the player out.
   A network error, 429, 403 or 5xx keeps `raffwin.signed_in`, shows the offline banner and
   retries with back-off.
5. **Sign-in lock** (replaces the lock sentence in 1.4). Failures are counted per identifier
   hash whether or not an account exists: 5 from one IP hash in 15 minutes lock that
   identifier for that IP hash for 15 minutes; 20 from all addresses in an hour lock it for
   everyone for 15 minutes. While locked, every attempt gets "Those details are not right.
   Try again in N minutes, or reset your password." and the password is not checked (one
   dummy argon2 still runs). A lock never ends live sessions. Counting uses
   `security_events` under an advisory lock, as the admin web login does.
6. **No enumeration, completed.** `reset/start` and `signup/start` write a challenge row in
   every case (no code hash when nothing can verify), so limits, resend and 429 behave the
   same. Every `*/start` route sends its message **after** the response has gone out
   (failures recorded in `outbound_messages`), so timing shows nothing.
7. **Challenges.** Purposes: `signup`, `claim`, `claim_contact`, `reset`, `contact`;
   `contact` carries `user_id`. `signup/verify` accepts signup, claim and claim_contact;
   `reset/verify` accepts reset; `account/contact/verify` accepts contact for the caller
   only. Anything else: "That code is not right or has expired." The try counter is raised
   by one `UPDATE ... WHERE attempts < 5 AND used_at IS NULL RETURNING` **before** the
   comparison; `used_at` is set in the transaction that creates the account or sets the
   password. A resend replaces the code and does not restore tries. On use or expiry the
   payload is set to null.
8. **SMS limits** (replaces the caps in 1.3). Per destination: 3 an hour, 8 a day.
   Per IP hash: setting `auth.ip_hourly_cap` (default 30). `auth.sms_daily_cap` (default 500)
   counts only codes to numbers that are on no account; numbers on an account draw on
   `auth.sms_daily_cap_known` (default 500). Both answer the same 429 and raise an admin
   alert once a day. `account/contact/start` is also limited to 5 a day per user.
9. **Contact change.** `POST /account/contact/start { identifier, password }` requires the
   current password (wrong ones count toward the sign-in lock). On verify, a notice goes to
   the old contact of the same kind. If the new contact is on another account, verify
   answers 409 "That number or email is already on another Raffle Win account." and changes
   nothing (said only after the code proves control). `users.email` has a unique index on
   `lower(email)` where email is not null.
10. **Password-setting routes** (`reset/verify`, `claim/complete`, `signup/verify` for a
    claim, `/account/password/first`) revoke every other session of the account, clear the
    sign-in lock, set `claimed_at` when it was a legacy account, and mark every unused claim
    token of that user used.
11. **`POST /account/password/first`** (authed) `{ password, identifier? }` → `AuthSession`
    or `Challenge`. 409 when the account already has a password.
12. **Telegram sign-in.** In mode `legacy`, `/auth/telegram` signs in only accounts whose
    `password_hash` is null. For an account with a password it answers 401 `AUTH_INVALID`
    "Sign in with your phone or email and password." and opens no session.
13. **Claim links** are `https://<app>/claim#t=<token>` (fragment, never sent to a server);
    admin reset links likewise use `#t=`. The client reads the fragment, removes it with
    `history.replaceState`, then calls the API. The boot rewrite of old `#/path` links only
    touches hashes that start with `#/`. A claim token is void once the account has a
    password (409 "This account is already set up. Sign in."); the bot and broadcasts never
    mint a link for an account that has a password; the token is marked used in the
    transaction that sets the password, never at `claim/check`.
14. **Phone-required checks.** A player with no verified phone who tries to enter a raffle,
    send Raffs or save KYC gets `PHONE_REQUIRED` ("Add and verify your phone number first.")
    and the client opens the add-phone flow in place. While SMS is not configured
    (`signup.phone` false) a verified email satisfies these three checks, so an email
    account is never stuck. The feature text for `require_phone_for_entry` loses its
    Telegram wording.
15. Sign-up, contact verify and claim refuse any email whose domain is `pay.<app host>`
    (the placeholder domain top-up orders used before 18 Dec 2026; it stays reserved).
16. **Logging.** pino redact paths: `req.headers.authorization`, `req.headers.cookie`,
    `res.headers["set-cookie"]`, and `*.password`, `*.newPassword`, `*.code`, `*.token`,
    `*.apiKey`, `*.api_key`, `*.secretKey`. A provider failure is logged as its
    `ProviderError` kind and message only, never the request, URL or headers.
    `outbound_messages` masks one-time links as well as code digits. A test builds the
    production logger options and asserts a logged response carries no `Set-Cookie` value.

### 8.2 Payments
1. **Schema.** Migration 0028 drops NOT NULL on `telegram_id` in `users`, `notifications`,
   `purchases` and `admin_password_resets`.
2. **Ledger.** Settle posts **one** ledger row of type `purchase` for base + bonus (note
   "Bought for ₦N", plus "(N bonus)" when there is one), `referenceType 'purchase'`,
   `referenceId` = the purchases row id, exactly as `creditPurchase` does; the bonus lives
   only in `purchases.bonus_raffs`. No `bonus` ledger row. The purchases row carries
   `user_id`, `telegram_id` (or null), `quote_id` = the order id, and the `rate_id`,
   price, base and bonus **stored on the order at creation** (never recomputed), source
   `paystack`, `paid_at` = Paystack's. The user row is locked `FOR UPDATE` by `users.id`.
   Settle also calls `tellReferrerTopUp` as `creditPurchase` does (no commission on a
   purchase). A test credits an account with no Telegram id.
3. **Key mode.** `PUT /admin/v1/integrations/paystack` refuses a `secretKey` not starting
   `sk_live_` when `NODE_ENV` is production, and one not starting `sk_test_` when staging.
   `topup.enabled` is false while the stored key breaks this rule or `PUBLIC_APP_URL` is
   unset. In production the verify answer must have `domain: 'live'`; otherwise the order
   is flagged `test_payment`, never credited.
4. **Order states**: `pending`, `paid`, `flagged`, `resolved_credited`, `resolved_refunded`,
   `failed` (initialize failed), `abandoned`. The order row is inserted and **committed** as
   `pending` (with rate id, price, base, bonus, kobo and `credit_until = created_at + 2 h`)
   **before** Paystack is called. A verify answer of failed or abandoned never changes the
   order; only the 24 h rule sets `abandoned`, and only once Paystack answered about the
   payment after the 24th hour (a transaction status, or 400/404; never a timeout, 5xx, 429,
   401/403 or an unreadable answer), or after 7 days whatever it said; with Paystack not set
   up nothing is abandoned. Settle acts on any order that is `pending`,
   `failed` or `abandoned`; it re-reads the status under the row lock and returns `already`
   for the rest; a unique violation on `purchases_reference_key` is also `already`. Verify
   must return the same reference. A player who is not `active` at settle is flagged
   `account_suspended`. Paystack's `paid_at` later than `credit_until` is flagged
   `late_payment`; success on an `abandoned` order paid inside `credit_until` was paid on
   time and is credited on the order's terms. A refund or dispute already noted on the order
   (read under the row lock) is flagged `refunded_or_disputed`. Amount or currency mismatch is flagged
   `amount_mismatch`. A verified success under one of our references (`RAFF-` or `rw_`) with no order raises alert `unmatched_payment`.
5. **Quote.** Options returns `rate: { id, nairaPerRaffKobo, validUntil }`. `POST /v1/topup`
   body gains `rateId`; when it is not the current hour's quote: 409 `RATE_EXPIRED`
   ("The price changed. Check the new amount and press Pay again.") and the client reloads
   options. Maths: `base = floor(naira * 100 / nairaPerRaffKobo)`, refused when base < 1;
   `bonus = floor(base * pct / 100)`; with two packages of the same naira the larger percent
   applies. `payBy` = `credit_until`. The client computes "You get N Raffs" with the same
   integer maths (helper in shared).
6. **Idempotency.** Unique `(user_id, idempotency_key)`. A repeat with the same naira,
   method and rateId returns the same order only while it is `pending` and has an
   authorizationUrl; a repeat with different values answers 400 `INVALID_INPUT`. If
   initialize fails or times out the order becomes `failed`, the answer is 502-class
   `NOT_READY` ("The payment could not start. Try again in a minute."), and the client makes
   a new key for the next press. A reference is never sent to initialize twice. Failed
   orders do not count toward the 5 unpaid an hour. Initialize sends `currency: 'NGN'`.
7. **Webhook order of work:** check the signature (bad: 401 + security event); parse; read
   the reference from `data.reference`, `data.transaction_reference` or
   `data.transaction.reference`; if it matches neither `^RAFF-[0-9A-F]{32}$` (every new
   order) nor `^rw_[0-9a-f]{32}$` (orders made before migration 0029) answer 200 and
   **store nothing** (the Paystack account is shared with another business, and a forwarder
   sends every event on it); otherwise store
   the event (a duplicate hash is not an error and does not skip the work), answer 200, then
   settle. Own limiter of 600/min. Top-up must work with **no webhook at all** (status poll
   + reconcile loop); a test proves it. For our references (`RAFF-` or `rw_`) `refund.processed`,
   `refund.pending` and every `charge.dispute.*` set `refunded_at` / `disputed_at` on the
   order and raise a high-severity alert once per order and kind; no Raffs are taken back
   automatically.
8. **Resolve** works only on a `flagged` order, under its row lock, in one transaction with
   an audit row and a reason of at least 10 characters. `credit`: verify with Paystack again;
   refuse (`NOT_READY`, saying why) unless still success, NGN, not refunded, disputed or
   reversed (refund and dispute checked again on the locked row) and
   (production) domain live; base = floor(verified kobo / this hour's price), bonus 0,
   through the same insert as settle; above `sales.max_naira` only for a super admin.
   `refunded`: records the reason, credits nothing. A second resolve: `ALREADY_CLAIMED`.
9. **Paystack email** (owner's rule, 18 Dec 2026): the player's own confirmed email
   (`users.email` with `email_verified_at`), and nothing else. A player with none is
   refused with 409 `EMAIL_REQUIRED` ("Confirm your email first. Paystack sends your
   receipt there.") before any order row is written or Paystack is called; the check
   runs again under the player's row lock in the order transaction, so an email removed
   meanwhile cannot slip through. An address typed but never confirmed
   (`users.email_unverified`, or a contact change whose code was not typed back) does not
   count. `GET /v1/topup/options` reports `needsEmail`. The player confirms an email
   once, on the top-up screen (5.3), through the contact-change routes
   (`/v1/account/contact/start` and `/verify`, 1.4 and 8.1.9: password, code to the
   address, same limits, `CONTACT_IN_USE` only after the code); it is saved on the account
   and every later top-up uses it with no extra step. While email codes cannot be sent
   the screen says so and to try again later; there is no fallback address. Until
   18 Dec 2026 a player without one got `u<user id as 32 hex>@pay.<host of
   PUBLIC_APP_URL>`; orders made then keep it in `paystack_email` and settle as before.
   `callback_url = new URL('/wallet/topup/done', PUBLIC_APP_URL).toString()`.
10. **Done page** text for failed or abandoned: "We have not received a payment for this
    order. If you did pay, your Raffs arrive by themselves; quote this reference."
11. **Finance.** `admin/finance.ts` is not edited. `GET /admin/v1/payments/summary?from=&to=`
    returns `paystackFeesNaira`, `feesKnownFor`, `flaggedNaira`; the client shows it as
    "Paystack fees (in-app payments only)", not subtracted from profit.
12. **Shared webhook.** The Paystack card shows the address with: "Add this address to the
    payment forwarder's target list. Do not change the webhook URL in the Paystack
    dashboard: the account is shared and has only one."

### 8.3 Messaging
1. **Claim links are never stored.** A claim-link message keeps the literal placeholder
   `{claim_link}` in `notifications.text`. The Telegram sender mints the token when it
   dispatches (only the hash goes to `account_claim_tokens`), puts it in the outgoing URL
   button and writes nothing back; a retry mints a new token and voids the earlier one.
   `claimLink: true` is refused unless `channels` is exactly `['telegram']`. Listings,
   inbox, audit and `outbound_messages` show the placeholder.
2. **Kinds.** Marketing kinds are `reminder`, `comeback`, `raffle_new`, `feature`, and the
   broadcast form of `raffle_soon` and `raffle_drawn`; they never go by SMS and go by email
   only with `contact_email` on. Accounts created on the web start with `contact_email`
   true; every marketing email carries a one-click unsubscribe link
   (`GET /v1/public/unsubscribe?u=<signed token>`, HMAC with `JWT_SECRET`, turns
   `contact_email` off and shows a plain confirmation page). `reminder` is not written to
   the inbox, and engagement skips a player with no Telegram and no opted-in verified
   email. So that email reaches them, the default `messaging.email_kinds` also lists
   `reminder`, `comeback` and `raffle_new` (section 3.3's list plus these three), and
   Settings > Engagement edits `messaging.email_kinds` and `messaging.sms_kinds` (a
   marketing kind is refused for SMS). An `inapp` row with `not_before` in the future is
   hidden from the inbox until then.
3. **Admin broadcasts** go on exactly the channels ticked, to every audience member with
   that verified contact, whatever `messaging.sms_kinds` and `messaging.email_kinds` say;
   email still honours the unsubscribe.
4. **Provider URLs.** Termii `baseUrl` must be https with a host ending `.termii.com`. The
   ZeptoMail host must be one of a fixed list in shared (`api.zeptomail.com`, `.eu`, `.in`,
   `.com.au`, `.jp`, `.ca`, `.sa`). A PUT that changes baseUrl or host must carry the secret
   again in the same request, otherwise the stored secret is cleared. Provider calls do not
   follow redirects.
5. **`ADMIN_DATA_KEY` stays optional.** Without it the API starts,
   `GET /admin/v1/integrations` reports `keyMissing: true`, and PUT answers 409 `NOT_READY`
   ("Add ADMIN_DATA_KEY to the server settings first."). A secret that cannot be decrypted
   counts as not configured and raises an admin alert; it never throws.
6. **Admin alerts.** While the bot is configured, an alert is also sent by Telegram to
   bound admins holding `alerts.receive` who have no verified email. Delivery is queued
   after commit, never inside a money transaction. Alert kinds also include
   `payment_refunded`, `payment_disputed`, `unmatched_payment`.

### 8.4 Admin
1. **Second step, item 2** becomes: a code by email when the admin **has an email on record**
   and ZeptoMail is enabled; a successful email code sets `admin_users.email_verified_at`.
   An admin with no email falls through to item 3 (Telegram). If the email send fails with a
   `ProviderError` and item 3 is available, the code goes by Telegram instead.
2. **Own email.** `POST /me/email/start { email, password }` and
   `POST /me/email/verify { challengeId, code }` set or change the admin's own email (code to
   the new address, notice to the old one, audited, security event `admin_email_changed`).
   Only this flow and admin creation write `admin_users.email`. My account asks for it while
   it is empty.
3. **Enrol** (`method: 'enrol'`) is offered only to an admin with no TOTP who has never
   completed a sign-in (`last_login_at` is null) or whose second factor was reset from the
   server shell. Any other admin with no deliverable second step gets 409 `NOT_READY` naming
   the cause. CLIs: `admin:reset-2fa --username` (clears TOTP and recovery codes, revokes
   sessions and devices, allows one enrol, audited) and `admin:set-master`.
4. The "protect this account" dismissal count is stored on the server; after three,
   `requireAdmin` allows only `/me/*` and `/auth/logout` until TOTP is confirmed.
   `/me/totp/start` requires the current password. `/auth/reset/complete` requires a TOTP
   or recovery code whenever the admin has TOTP. `/admin/v1/auth/reset` and
   `/admin/v1/auth/device` use the 20/min limiter.
5. **Role guards, completed.** An admin may create an account with, or assign, only a role
   whose permissions are all held by the actor. Creating, changing the role of, resetting
   the password of, disabling or enabling an account whose role is `super_admin`, and
   assigning `super_admin`, is for super admins only. Only a super admin may put
   `roles.manage`, `admins.manage` or `integrations.manage` on a role. An admin whose role
   key has no live `admin_roles` row has no permissions.
6. **4.4 Players without Telegram.** Every admin route that takes a player handle accepts
   the player id (uuid), username, phone (+234 or leading 0) or email; Telegram ids stay
   accepted. The client always sends `user.id`. `AdminUserSummary.telegramId` becomes
   `number | null` and gains `hasPassword`, `claimedAt`, `emailVerified`. Delete
   confirmation is the username. The Players tab gets filters "Holds Raffs" and "Not claimed
   yet" with CSV export (name, phone, balance, claimed).
   `POST /admin/v1/users/:id/claim-link` (permission `users.claim_link`, super admin by
   default, audited, reason required) returns a one-time account link once, for a legacy
   player who cannot be reached by phone or bot.
7. **Books.** `book_entries.amount_kobo` and `book_accounts.opening_balance_kobo` are
   `bigint` (drizzle mode `number`), CHECK `amount_kobo > 0 and <= 100000000000000`. Sums
   are bigint or numeric mapped with `Number`, never cast to int. Every Books request and
   response carries `amountKobo`. `POST /books/entries` body:
   `{ accountId, direction, amountKobo, category, occurredOn, counterparty?, note, reference?, raffleId?, idempotencyKey }`,
   unique `(created_by_admin_id, idempotency_key)`; `occurredOn` may not be in the future.
   Transfers are created only by `POST /books/transfers` (both legs in one transaction,
   category `transfer`, different active accounts); `POST /books/entries` refuses category
   `transfer`. Voiding an entry with a `transfer_group_id` voids both legs. The trigger
   allows one change only: the three void columns from NULL to a value. Summary totals
   exclude `transfer`; `sales_settlement` is shown on its own line marked "already counted
   in Cash received"; no Books figure is added to Finance profit or cash.
   `opening_balance_kobo` can change only while the account has no entries. Reads need
   `books.read`, writes `books.write`. `book_entries.raffle_id` has **no foreign key**.
   Books tables are never cleared by any reset part; their triggers let a transaction with
   `raffwin.data_reset = on` through only for completeness, and no reset uses it.
8. **Data reset and Delete player** (`admin/data-reset.ts`): the players and finance parts
   and Delete player also remove the player's top-up orders, payment events, challenges,
   claim tokens and inbox rows, child-first; `test_money` removes only `failed` or
   `abandoned` orders with no payment on them (it keeps every purchase and every order money
   is tied to) and is refused while any order is `pending` or `flagged`. Delete player is
   refused while the player has an order `pending` or `flagged`.
   `data-reset.test.ts` gains a player with a paid order and a raffle named in a book entry.

### 8.5 Web client and serving
1. On the admin host every page is the admin. On the player host `/admin` forwards to the
   admin host when the build names one (`VITE_ADMIN_URL`), as today; the admin renders in
   place only in builds without that setting.
2. **Speed.** Every route except landing, sign-in and sign-up is lazy; landing and the auth
   screens do not import framer-motion, the draw show or the sound engine. The splash shows
   only while boot is pending, with no minimum hold. The two latin woff2 fonts are
   preloaded. Budget: JS needed for the first paint of `/` is at most 150 KB gzip, checked
   by a size script (`pnpm --filter @raffwin/miniapp size`). Admin chunks are left out of
   the service worker precache and fetched on demand. A failed lazy import shows "A new
   version is ready" and reloads the page once.
3. **Serving.** The SPA fallback applies only to paths with no file extension outside
   `/api/` and `/assets/`; a missing file answers 404 with `no-store`. `worker-src 'self' blob:`
   (the confetti worker). `/api/v1/media/*` is served `public, max-age=31536000, immutable`.

### 8.6 Work packages, final (replaces the table in section 7)
Order: **F1 → F2 → { A1, A2, A3, A4, W1 } in parallel → { W2, W3 } in parallel (after W1) → integration**.
The package that changes a behaviour repairs its existing tests in the same change.

| Package | Owns (may edit) |
|---|---|
| F1 schema and contract | `apps/api/src/db/schema.ts`, `apps/api/drizzle/**` (migration `0028_m23_web_platform`), `apps/api/src/config.ts`, `apps/api/src/context.ts`, `apps/api/src/lib/**`, `apps/api/src/services/integrations.ts`, `apps/api/src/services/admin-alerts.ts`, `apps/api/src/services/settings.ts`, `apps/api/test/{helpers,fixtures,global-setup}.ts`, all of `packages/shared/src/**`, `docs/WEB-APP-SCHEMA.md`, and the minimal type fixes anywhere that the nullable `telegram_id` forces |
| F2 seams | `apps/api/src/{app,server}.ts`, `apps/api/src/http/{routes,middleware}.ts`, `apps/api/src/admin/routes.ts`, `apps/api/src/services/worker.ts`, new empty router and loop files for every package below (already mounted), the final signatures `enqueue(db, { userId, ... })` and `can(caller, permission)` with **every caller updated**, moving the existing auth, broadcast, admin-auth and admins handlers out of the two routes files into the per-package router files |
| A1 player auth | `apps/api/src/services/web-auth/**`, `apps/api/src/services/{auth,account,phone,referrals}.ts`, `apps/api/src/http/{routes-auth,routes-account,routes-public}.ts`, tests `auth*.test.ts`, `account*.test.ts`, `web-auth*.test.ts`, `public*.test.ts` |
| A2 messaging | `apps/api/src/providers/{termii,zeptomail}.ts`, `apps/api/src/services/{notify,engagement,engagement-messages,draw-reminders,referral-notices}.ts`, `apps/api/src/services/messaging/**`, the enqueue call sites in `services/{draw,transfers}.ts` and `admin/{approvals,guard,features-admin}.ts` (those lines only), `apps/api/src/admin/{messages,integrations}.ts`, `apps/api/src/admin/{routes-integrations,routes-broadcasts}.ts`, `apps/api/src/http/routes-inbox.ts`, `apps/api/src/bot/**`, `apps/api/src/cli/setup-bot.ts`, every test that reads notifications or drives the bot |
| A3 payments | `apps/api/src/providers/paystack.ts`, `apps/api/src/services/topup/**`, `apps/api/src/services/purchases.ts`, `apps/api/src/http/{routes-topup,paystack-webhook}.ts`, `apps/api/src/admin/{payments,routes-payments}.ts`, tests `topup*.test.ts`, `payments*.test.ts`, `relay.test.ts` |
| A4 admin | `apps/api/src/admin/{permissions,session,web-login,password-reset,admins,roles,books,totp,operations,data-reset,risk,devices,tags}.ts`, `apps/api/src/admin/{routes-roles,routes-books,routes-admin-auth,routes-admins}.ts`, `apps/api/src/cli/{create-admin,admin-reset-2fa,admin-set-master}.ts`, tests `admin*.test.ts`, `password-reset.test.ts`, `data-reset.test.ts`, `roles*.test.ts`, `books*.test.ts` |
| W1 web shell and auth | `apps/miniapp/{index.html,vite.config.ts,package.json,tsconfig*.json,eslint.config.js,.env.*,public/**,scripts/**}`, `apps/miniapp/src/{main.tsx,vite-env.d.ts,app/**,api/**,services/**,store/**,hooks/**,components/**,styles/**,data/**}`, `apps/miniapp/src/features/{auth,landing,splash,onboarding,phone}/**`. Keeps `services/telegram.ts` and `api/index.ts` exporting no-op shims (`getWebApp` null, `isInsideTelegram` false, `usingRealApi` true) so W2 and W3 files compile until they are converted |
| W2 player features | `apps/miniapp/src/features/{wallet,inbox,profile,kyc,referrals,dashboard,raffles,community,streak,transfer,welcome}/**` |
| W3 admin client | `apps/miniapp/src/features/admin/**` |
| D deploy (done by the lead, each server change an approved step) | `infra/**`, the release assembler, vhost changes of section 6, `ADMIN_DATA_KEY`, `PUBLIC_APP_URL`, `CORS_ORIGINS`, the webhook forwarder target |
