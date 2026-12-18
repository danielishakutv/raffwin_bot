# Raffle Win web platform: schema and contract (package F1)

What the foundation package put in place for the web app and PWA rebuild
(`docs/WEB-APP-SPEC.md`). Every other package builds on this: read it before
writing a route, a loop or a screen. Section numbers below refer to the spec.

- Migration: `apps/api/drizzle/0028_m23_web_platform.sql` (one file, forward-only,
  additive; nothing is dropped but the one index it replaces). Then
  `0029_m24_raff_reference.sql`: top-up references become `RAFF-<32 upper-case hex>`,
  and the CHECK `payment_orders_reference` takes that or the first form
  `rw_<32 lower-case hex>` (see payment_orders below).
- Schema: `apps/api/src/db/schema.ts` (row types exported for every new table).
- Shared contract: `packages/shared/src/{web-auth,web-auth-core,topup,topup-math,messaging,sms,password,admin-web}.ts`.

## 1. Rules the database enforces

House rules carried over: `forbid_update_delete()` (migrations 0002 and 0018)
refuses UPDATE/DELETE unless the transaction ran `SET LOCAL raffwin.data_reset = 'on'`
(the data reset). Two guard shapes are used:

| Guard | Tables |
| --- | --- |
| never deleted (`<table>_no_delete`, BEFORE DELETE) | `auth_challenges`, `account_claim_tokens`, `outbound_messages`, `integrations`, `admin_alerts`, `payment_orders`, `admin_roles`, `admin_recovery_codes`, `book_accounts` |
| append-only (`payment_events_append_only`, BEFORE UPDATE OR DELETE) | `payment_events` |
| void only (`book_entries_void_only()`, BEFORE UPDATE OR DELETE) | `book_entries`: the only UPDATE allowed sets `voided_at`, `voided_by_admin_id`, `void_reason` together on a row not yet voided, every other column unchanged |

The data reset and "Delete player" (`admin/data-reset.ts`) must learn about the
new tables before they hold rows: `auth_challenges.user_id`,
`account_claim_tokens.user_id` and `payment_orders.user_id` reference `users`,
so deleting a player who has rows there fails on the foreign key. See the
notes for A1 and A3.

## 2. Changed tables

### users
| Column | Type | Notes |
| --- | --- | --- |
| `telegram_id` | bigint, now **nullable** | null for accounts made on the web; `users_telegram_id_key` still unique where set |
| `email` | text | **verified only**, lower-case. CHECK `users_email_verified`: `email IS NULL OR (email_verified_at IS NOT NULL AND email = lower(email))`. Unique `users_email_key` on `lower(email)` where not null. The only address ever given to Paystack (spec 8.2.9); a player with none confirms one on the top-up screen first |
| `email_verified_at` | timestamptz | |
| `email_unverified` | text | the data move: every address typed into the old profile form was moved here and `email` emptied (`UPDATE users SET email_unverified = email, email = NULL WHERE email IS NOT NULL`), then the unique index was built. Never used to sign in, to send, or for Paystack |
| `password_hash` | text | argon2id. CHECK `users_password`: hash and `password_set_at` are both null or both set, and the hash starts `$argon2id$` |
| `password_set_at` | timestamptz | |
| `claimed_at` | timestamptz | when a Telegram-era account got its password |
| `signup_channel` | text, default `telegram` | `telegram` \| `phone` \| `email` (CHECK `users_signup_channel`) |

A legacy account is `telegram_id IS NOT NULL AND password_hash IS NULL`.
`phone` was already verified-only (`users_phone_key`).

### sessions
`device_label` text: "Chrome on Android" style label for the sessions list (spec 1.6).

### purchases
`telegram_id` now **nullable** (in-app top-ups have no Telegram id). `origin`
text default `sales_site` (CHECK `purchases_origin`: `sales_site` \| `in_app`).
Idempotency stays on `purchases_reference_key`.

### notifications (the player outbox, now multi-channel, spec 3.3)
| Column | Notes |
| --- | --- |
| `telegram_id` | now nullable: set only on channel `telegram` |
| `channel` | default `telegram`; `telegram` \| `inapp` \| `sms` \| `email` (CHECK `notifications_channel`) |
| `destination` | E.164 phone for sms, address for email (CHECK `notifications_addressed`: telegram rows have `telegram_id`, sms/email rows have `destination`) |
| `title`, `link` | inbox heading and the deep link |
| `provider_message_id`, `units` | what Termii or ZeptoMail answered; units for SMS |
| `read_at` | inbox read state |

Indexes: `notifications_dedupe_key` is now unique on `(user_id, channel, dedupe_key)`
where `dedupe_key` is not null (it was `(user_id, dedupe_key)`), so one event may
go out once per channel. New: `notifications_channel_due_idx (channel, status, not_before)`,
`notifications_inbox_idx (user_id, created_at, id) WHERE channel = 'inapp'`,
`notifications_unread_idx (user_id) WHERE channel = 'inapp' AND read_at IS NULL`.

### broadcasts
`channels` jsonb default `["telegram"]` (CHECK `broadcasts_channels`: an array of
1 to 4), `sms_text`, `email_subject`, `claim_link` boolean default false (CHECK
`broadcasts_claim_link`: only with `channels = ["telegram"]`).

### security_events
Category gains `account`, `payment`, `messaging` (TypeScript enum only; no
database CHECK). New index `security_events_kind_idx (kind, occurred_at)`.

### admin_users
`role` is now plain text holding an `admin_roles.key` (no foreign key: an admin
whose role has no live row has no permissions). New: `email_verified_at`, `phone`,
`totp_confirmed_at`, `totp_pending_secret_enc`, `totp_pending_at`,
`totp_prompt_dismissals` int default 0, `enrol_allowed` boolean default false.
CHECK `admin_users_totp`: confirmed implies a stored secret; dismissals >= 0.
`email` keeps its unique index `admin_users_email_key`.

### admin_sessions
`second_step` text: how the session's sign-in finished (`totp` \| `email` \| `telegram` \| `enrol` \| `recovery`).

### admin_web_logins
`code_hash` now **nullable**; `method` text default `telegram`; `enrol_secret_enc`; `sent_to`.
CHECK `admin_web_logins_method`: method in `totp, email, telegram, enrol`;
`code_hash` set exactly for `email` and `telegram`; `enrol` carries `enrol_secret_enc`.

### admin_password_resets
`telegram_id` now **nullable**; `method` text default `telegram` (`telegram` \| `email`);
`ip_hash`. CHECK `admin_password_resets_method`: a telegram reset has a Telegram id.

## 3. New tables

### auth_challenges (one-time codes, spec 1.3 and 8.1.7)
`id`, `purpose` (`signup, claim, claim_contact, reset, contact, admin_email`),
`channel` (`sms` \| `email`), `destination` (normalised identifier), `user_id`
(fk users, nullable), `admin_id` (fk admin_users, nullable), `code_hash`
(`sha256("<id>:<code>")`, `lib/crypto.ts oneTimeCodeHash`), `payload` jsonb
(`{ passwordHash?, fullName?, ref?, claimTokenId? }`, set to null on use or expiry),
`attempts` (0..5), `send_count` (default 1, at most 3), `last_sent_at`,
`destination_known` (the number or address is on an account: decides which SMS cap counts it),
`ip_hash`, `user_agent`, `expires_at`, `used_at`, `created_at`.
CHECKs `auth_challenges_purpose`, `_channel`, `_counts`, `_owner` (admin_email has
`admin_id` and no `user_id`; others no `admin_id`). Indexes on
`(destination, created_at)`, `(ip_hash, created_at)`, `(user_id, created_at)`,
`(channel, created_at)` for the database-backed limits.

### account_claim_tokens (claim links, spec 1.5)
`user_id` fk, `token_hash` (unique `account_claim_tokens_token_key`), `source`
(`bot` \| `broadcast` \| `admin`), `notification_id`, `created_by_admin_id`,
`expires_at` (14 days, `CLAIM_LINK_DAYS`), `used_at`, `voided_at`.

### outbound_messages (every send outside the player outbox, spec 3.1)
`channel` (`sms` \| `email` \| `telegram`), `purpose` (`OUTBOUND_PURPOSES`),
`destination`, `to_name`, `subject`, `body` (codes and link tokens masked with
`lib/mask.ts maskForRecord` when it is a record), `meta` jsonb, `status`
(`pending, sending, sent, failed, skipped`), `attempts`, `not_before`, `locked_at`,
`sent_at`, `provider_message_id`, `units`, `error_kind` (a `ProviderError.kind`),
`error`, `user_id` (no fk), `admin_id`, `alert_id`, `ref_type`, `ref_id`, `dedupe_key`.
Unique `outbound_messages_dedupe_key (channel, dedupe_key)`; due index
`outbound_messages_due_idx (status, not_before)`.

### integrations (provider keys, spec 3.2 and 8.3)
Primary key `key` (`paystack` \| `termii` \| `zeptomail`, CHECK `integrations_key`),
`config` jsonb (not secret), `secrets_enc` (one AES-256-GCM blob of
`{ <secretName>: value }`), `secret_hints` jsonb (`{ <secretName>: last 4 }`, plus
`mode` for Paystack), `enabled`, `last_test_at/ok/message`, `consecutive_failures`,
`last_failure_at/message`, `last_success_at`, `updated_by_admin_id`.
Seeded: three switched-off rows.

### admin_alerts (spec 3.7)
`kind`, `severity` (`low, medium, high, critical`), `title`, `body`, `data`,
`dedupe_key` (unique `admin_alerts_dedupe_key` where set), `deliveries_queued_at`,
`acknowledged_at`, `acknowledged_by_admin_id`, `ack_note` (CHECK
`admin_alerts_acknowledged`: both or neither).

### payment_orders (in-app top-up, spec 2 and 8.2)
Settle-relevant columns: `reference` (unique `payment_orders_reference_key`,
CHECK `^RAFF-[0-9A-F]{32}$` or `^rw_[0-9a-f]{32}$` since migration 0029: every
new order is `RAFF-` and upper-case hex; `rw_` and lower-case hex is the first
form, never made again, still settled, refunded, disputed and searched like the
new one), `user_id`, `idempotency_key` (unique
`payment_orders_idempotency_key (user_id, idempotency_key)`), `method`,
`naira_kobo` (whole naira: `% 100 = 0`), `rate_id`, `naira_per_raff_kobo`,
`base_raffs`, `bonus_raffs`, `bonus_percent` (0..15), `package_label`, `status`,
`paystack_email` (the player's confirmed email at the time of the order, spec 8.2.9;
orders made before 18 Dec 2026 may hold the old `u<hex>@pay.<app host>` placeholder),
`credit_until` (after it a payment is flagged `late_payment`),
`paid_kobo`, `paid_currency`, `fees_kobo`, `paid_at`, `paystack_id`,
`paystack_channel`, `paystack_domain` (`test` on a live site is flagged),
`purchase_id` (unique `payment_orders_purchase_key`), `credited_raffs`,
`credited_at`, `settled_via` (`webhook` \| `status` \| `reconcile` \| `admin`),
`flag_reason` (`PAYMENT_FLAG_REASONS`), `flag_detail`, `flagged_at`, `resolution`
(`credit` \| `refunded`), `resolve_reason`, `resolved_by_admin_id`, `resolved_at`,
`refunded_at`, `disputed_at`. Loop columns: `last_checked_at`, `check_count`,
`last_verify_status` (index `payment_orders_reconcile_idx` on `last_checked_at`
where pending). Initialise columns: `authorization_url`, `access_code`,
`initialized_at`, `init_error`.

CHECKs: `payment_orders_reference`, `_method`, `_status`, `_amounts`,
`_credited` (Raffs exist exactly when `paid` or `resolved_credited`: then
`purchase_id`, `credited_at` and `credited_raffs > 0`), `_flagged` (flagged or
resolved orders say why), `_resolved` (resolved iff `resolved_at`, with admin,
reason and a matching `resolution`).

### payment_events (append-only)
`provider` (default `paystack`), `event`, `reference`, `order_id` (fk, nullable),
`payload_hash` (unique `payment_events_payload_hash_key`: the same delivery is
stored once), `payload`, `ip_hash`, `received_at`.

### admin_roles (spec 4.5)
`key` pk (CHECK `admin_roles_shape`: `^[a-z0-9_]{2,40}$`), `name` (unique
`admin_roles_name_key` on `lower(name)`), `description`, `permissions` jsonb array,
`is_system`, `archived_at`, `created_by_admin_id`, `updated_by_admin_id`.
Seeded with `DEFAULT_ROLES` from `@raffwin/shared/admin-web` (a test compares
them): the five roles as `admin/permissions.ts` had them, plus `payments.read`,
`books.read`, `books.write`, `alerts.receive` for finance; `super_admin`
(`is_system`) holds all 39 permissions.

### admin_recovery_codes
`admin_id`, `code_hash` (unique `admin_recovery_codes_code_key (admin_id, code_hash)`),
`used_at`, `voided_at`.

### book_accounts and book_entries (spec 4.6)
`book_accounts`: `name` (unique on `lower(name)` among live accounts), `kind`
(`bank, cash, wallet, processor, other`), `currency` `NGN`, `opening_balance_kobo`
(bigint), `note`, `archived_at`.
`book_entries`: `account_id`, `direction` (`in` \| `out`), `amount_kobo` bigint
(CHECK `book_entries_amount`: > 0 and <= 10^14), `category`, `occurred_on`
(date, string mode), `counterparty`, `note`, `reference`, `raffle_id` (no fk),
`transfer_group_id` (CHECK `book_entries_transfer`: set exactly for category
`transfer`), `idempotency_key` (unique `book_entries_idempotency_key
(created_by_admin_id, idempotency_key)`), void columns (CHECK
`book_entries_void_complete`).

## 4. Shared contract

| File | What it holds |
| --- | --- |
| `web-auth-core.ts` (no zod, re-exported by the root) | cookie and header names (`rw_rt`, `X-Raffwin: 1`), code timings (`CODE_*`), `LOGIN_LOCK`, `AUTH_MESSAGES`, `CODE_INVALID_MESSAGE`, `LOGIN_FAILED_MESSAGE`, response types (`AuthSession`, `Challenge`, `ClaimCheck`, `PublicConfig`, `AccountSession`, `PublicRaffle`) |
| `web-auth.ts` | the request bodies: `signupStartBody`, `signupVerifyBody`, `codeResendBody`, `loginBody`, `resetStartBody`, `resetVerifyBody`, `claimCheckBody`, `claimCompleteBody`, `contactStartBody`, `contactVerifyBody`, `passwordChangeBody`, `passwordFirstBody`, `unsubscribeQuery` |
| `password.ts` | `validatePassword(password, identifier?)`: 8 to 200 characters, about 200 common passwords refused, not the sign-in name in any form |
| `validation.ts` | `parseIdentifier`, `validateIdentifier`, `normalizeEmail`, `EMAIL_RE` and `emailProblem` (the one plain-form email rule), `maskPhone`, `maskEmail`, `maskIdentifier` |
| `sms.ts` | `smsInfo` (GSM-7 160/153, UCS-2 70/67), `smsUnits`, `gsmSafe`, `SMS_MAX_CHARS` 459 |
| `topup-math.ts` | `topupQuote`, `topupBaseRaffs`, `topupBonusRaffs`, `packageFor`, `TOPUP_REFERENCE_RE` (new form `RAFF-<32 upper hex>`), `LEGACY_TOPUP_REFERENCE_RE` (first form `rw_<32 lower hex>`), `isTopupReference` (either form, exactly), `topupReferenceFrom` (a reference pasted in any case, as stored), `topupOutcome`, `paystackChannelsFor`, statuses and flag reasons |
| `topup.ts` | `topupBody`, `topupReferenceParam`, `TopupOptions`, `TopupStarted`, `TopupStatus`, `TOPUP_MESSAGES` |
| `messaging.ts` | channels, purposes, `ProviderErrorKind`, routing defaults, inbox types, integration config schemas and views, `isTermiiBaseUrl`, `ZEPTOMAIL_HOSTS`, `paystackKeyProblem`, `BroadcastPreview` |
| `admin-web.ts` | admin second steps, TOTP and recovery bodies, admin email and reset bodies, `PERMISSION_CATALOGUE` (39), `DEFAULT_ROLES`, role bodies, alerts, payments, books, claim links |
| `admin-schemas.ts` | `broadcastBody` with `channels` (default `["telegram"]` for old clients), `smsText`, `emailSubject`, `claimLink`, `testPhone`, `testEmail`; audiences `telegram_unclaimed`, `has_balance`; `webLoginVerifyBody` takes `code` or `recoveryCode` |
| `errors.ts` | new codes `LOGIN_FAILED` (401), `CODE_INVALID` (400), `CONTACT_IN_USE` (409), `TOTP_REQUIRED` (403) |
| `types.ts` | `Profile` adds `emailVerified`, `hasPassword`, `signupChannel`; `LiveSnapshot.unreadInbox?` |
| `schemas.ts` | `profilePatchBody` is `{ fullName, username }` only (strict: an email or phone is refused) |
| `referral.ts` | `referralLink(publicAppUrl, code)` gives `<app>/r/<code>`; `parseReferralPath`; `telegramReferralLink` (the old link) |
| `admin-types.ts` | `AdminRole` is a string; `AdminMe` adds `roleName`, `email`, `emailVerified`, `totpEnrolled`, `protect`; `AdminUserSummary.telegramId` nullable plus `emailVerified`, `hasPassword`, `claimedAt`; broadcast and notification channel fields |

## 5. API foundation

### Config (`apps/api/src/config.ts`)
- `BOT_TOKEN` optional. Without it: no bot client in `server.ts`, no webhook route
  (`app.ts`), `verifyTelegramData` answers `{ ok: false, reason: 'no_bot' }`,
  `cli/setup-bot.ts` exits with a message.
- `TELEGRAM_LOGIN` `legacy` (default) \| `off` \| `full`. Declared here; **not yet
  enforced** in `services/auth.ts` (A1).
- `ADMIN_DATA_KEY` stays optional (spec 8.3.5).
- New: `ADMIN_APP_URL` (admin reset links; unset means `<PUBLIC_APP_URL>/admin`),
  `PAYSTACK_API_URL` (default `https://api.paystack.co`; http allowed only in
  development and test, for a local stub).

### Context and channels (`context.ts`, `lib/channels.ts`)
```ts
interface SmsSender { send(to: string, text: string, opts?: { purpose: string }): Promise<{ providerId: string | null; units: number }> }
interface EmailSender { send(msg: EmailMessage): Promise<{ providerId: string | null }> }
interface Channels { telegram?: TelegramSender; sms?: SmsSender; email?: EmailSender }
AppContext.channels: Channels            // required; build the context with withChannels(base, { sms, email })
class ProviderError { kind: ProviderErrorKind; provider; status; retryAfterMs }
isProviderError, isRetryable(kind), toProviderError(error, provider)
```
`ctx.channels.telegram` is an accessor over `ctx.sendTelegram`: setting either sets both.
Fakes: `fakeSms()`, `fakeEmail()`, `fakeTelegram()` with `sent`, `last(to?)`,
`codeFor(to)`, `failNext(kind)`, `failFor(to, kind)`, `clear()`.

### Other lib helpers
| File | Use |
| --- | --- |
| `lib/cookies.ts` | `refreshCookie(config, token, expiresAtMs, nowMs)`, `clearRefreshCookie(config)`, `readRefreshCookie(header)`, `parseCookies(header)`: `rw_rt`, HttpOnly, SameSite=Strict, Path=/, Secure except development and test |
| `lib/identifier.ts` | `requireIdentifier(raw, field?)`: normalised `{ kind, value }` or INVALID_INPUT naming the field |
| `lib/mask.ts` | `maskForRecord(text)` (6-digit runs and `#t=`/`?token=` values), plus the shared `maskPhone`, `maskEmail` |
| `lib/crypto.ts` | adds `newOneTimeCode()`, `oneTimeCodeHash(challengeId, code)`, `sameHex(a, b)`, `newLinkToken()` |
| `lib/password-hash.ts` | `hashPlayerPassword`, `verifyPlayerPassword(hash \| null, password)` (hashes a dummy when there is no account, so timing says nothing) |
| `lib/signed-token.ts` | `signToken(secret, purpose, payload)`, `verifyToken(...)`; `UNSUBSCRIBE_PURPOSE` |
| `lib/locks.ts` | `LOCK_KEYS`: every advisory lock key, old and new (7273xx, 7274xx); `tryLock`, `tryLockOrBusy` (429 when held) and `withTryLock`, and the pool rule: no request waits on a lock whose holder needs another pooled connection, or on one that anyone can reach without signing in (18 Dec 2026) |
| `lib/logger.ts` | `loggerOptions(config)` with the spec 8.1.16 redact list (cookie, set-cookie, passwords, codes, recovery codes, tokens, secrets, Paystack signature) |
| `lib/http-error.ts` | `new HttpError(code, message, fields?, { status })` overrides the status (e.g. `NOT_READY` with 502, spec 8.2.6); `statusOf(code)` |

### services/integrations.ts
```ts
getPaystack(ctx): Promise<{ publicKey, secretKey, mode: 'live' | 'test' } | null>
getTermii(ctx): Promise<{ baseUrl, senderId, channel, apiKey } | null>
getZeptoMail(ctx): Promise<{ host, fromAddress, fromName, replyTo, token } | null>   // token without the Zoho-enczapikey prefix
invalidateIntegrations(ctx): void
listIntegrations(ctx): Promise<IntegrationsResponse>
saveIntegration(ctx, adminId, key, body: IntegrationPutBody, meta): Promise<IntegrationView>
recordIntegrationTest(ctx, key, ok, message): Promise<void>
recordProviderOutcome(ctx, key, { ok: true } | { ok: false, kind, message }): Promise<void>
```
Readers never throw and return null when the provider is switched off,
incomplete, has no key, `ADMIN_DATA_KEY` is missing, or the key cannot be
decrypted (that also raises `integration_unreadable` once per provider per day).
Reads are cached 30 s per database handle. `saveIntegration` audits
`integration.update` with field **names** only, records a high security event
`integration_updated`, clears a stored secret when `baseUrl`/`host` changes
without it, refuses without `ADMIN_DATA_KEY` (409 `NOT_READY`, "Add
ADMIN_DATA_KEY to the server settings first."). `recordProviderOutcome` raises
`provider_failing` on the 5th failure in a row (not counting `not_configured`).

### services/admin-alerts.ts
```ts
raiseAdminAlert(dbOrTx, { kind, severity, title, body, data?, dedupeKey? }): Promise<{ id, created }>
queueAlertDeliveries(ctx, limit = 50): Promise<{ alerts, messages }>
listAlerts(ctx, { state, cursor?, limit }): Promise<AlertsPage>
acknowledgeAlert(ctx, adminId, alertId, note, { ipHash }): Promise<AdminAlert>
```
Raise inside the caller's transaction; queue deliveries after commit (a worker
pass, never inside a money transaction). Recipients: active admins whose live
`admin_roles` row lists `alerts.receive`; email when verified, else Telegram
when the process has a bot and the admin is bound. Outbound rows are
`purpose 'admin_alert'`, dedupe `alert:<alertId>:<adminId>`.

### Settings (`services/settings.ts`)
`auth.ip_hourly_cap` (30), `auth.sms_daily_cap` (500), `auth.sms_daily_cap_known`
(500), `messaging.email_kinds` (`DEFAULT_EMAIL_KINDS`), `messaging.sms_kinds`
(`DEFAULT_SMS_KINDS`).

### Tests: helpers and fixtures
- `testApp()` sets `TELEGRAM_LOGIN=full` and returns `sms` and `email` fakes
  (also on `ctx.channels`).
- `member(http)` is unchanged: a Telegram account through `/v1/auth/telegram`.
- `webMember({ ctx, http }, { phone?, email?, username?, fullName?, password? })`:
  a web account with no Telegram id (phone verified by default; `email: true`
  adds a verified address; `phone: null, email: true` is email only), a real
  argon2id password and a session from `services/auth.ts createSession`. Same
  `Member` shape with `telegramId: null`, plus `phone`, `email`, `password`,
  `accessToken`, `refreshToken`.

## 6. The nullable telegram_id ripple (behaviour kept)

Everything that messages a player by Telegram now skips a player without a
Telegram id, so nothing changes for existing accounts:
broadcast fan-out and engagement candidates filter `telegram_id IS NOT NULL`;
the bot's outbox sender claims, reclaims and pauses only `channel = 'telegram'`
rows, and skips one without a Telegram id (`no telegram`); draws, transfers,
credits, reward notices and referral notices skip the bot message;
`isAdminAccount` and `/v1/admin-signin` refuse an account without Telegram;
"make admin from player" refuses one. `enqueue` no longer takes a
Telegram id (package F2, see section 8).
The referral summary still gives the bot link (`telegramReferralLink`) until
the web app's `/r/<code>` page exists. `admin/permissions.ts` reads the five
built-in roles; any other role key has no permissions until A4 reads `admin_roles`.

## 7. Notes for each package

**A1 player auth.** Enforce `TELEGRAM_LOGIN` in `services/auth.ts`. Codes:
`auth_challenges` with `oneTimeCodeHash`, `newOneTimeCode`, the per-destination
advisory lock `LOCK_KEYS.codeDestinationSpace`, the caps in settings `auth.*`
and `CODE_*` in shared; deliver through `ctx.channels.sms/email` and record in
`outbound_messages` with `maskForRecord`. Passwords: `lib/password-hash.ts`,
`validatePassword`. Sessions: `createSession` (add `device_label`), cookie
helpers in `lib/cookies.ts`. Every write of `users.email` must set
`email_verified_at` in the same statement (CHECK). Claim links:
`account_claim_tokens` + `newLinkToken` (store only the sha256). Data reset and
Delete player must also clear `auth_challenges`, `account_claim_tokens` rows
of the player (foreign keys).

**A2 messaging.** Real senders go on `ctx.channels.sms/email` in `server.ts`,
reading `getTermii`/`getZeptoMail` per send and calling
`recordProviderOutcome`; throw `ProviderError` only. Replace `enqueue` (drop the
`telegramId` argument) and route per `messaging.*_kinds`; the notifications
dedupe is per channel. A worker pass for `outbound_messages` and
`queueAlertDeliveries` (lock keys `outboundSender`, `alertsDeliver`). Remove
the `telegram_id IS NOT NULL` filters added in the ripple when the other
channels exist. Admin routes for integrations wrap `listIntegrations`,
`saveIntegration`, `recordIntegrationTest`.

**A3 payments.** `payment_orders`, `payment_events` as above; settle with one
`purchases` row (`origin 'in_app'`, `telegram_id` null) and set `purchase_id`,
`credited_at`, `credited_raffs` in the same transaction (CHECK
`payment_orders_credited`). `getPaystack(ctx)` gives the key and mode;
`ctx.config.PAYSTACK_API_URL` the address; `HttpError` with `{ status: 502 }` for
a payment that could not start. Alerts with `raiseAdminAlert(tx, ...)` and
dedupe keys `payment_flagged:<orderId>` and so on. Data reset and Delete player
must handle `payment_orders` (no-delete trigger, data_reset escape) and its fk to users.

**A4 admin.** `admin_roles` is seeded; make `permissions.ts` read it (cached),
keep `super_admin` holding everything. TOTP columns on `admin_users`,
`admin_recovery_codes`, `admin_web_logins.method`/`enrol_secret_enc`,
`admin_sessions.second_step`, `admin_password_resets.method`. Fill
`AdminMe.roleName` from `admin_roles` and `protect` from
`totp_prompt_dismissals` (today: built-in names and `{ show: false, mustEnrol: false }`).
Books: `book_accounts`, `book_entries` (void only), lock `LOCK_KEYS.bookTransfer`.

**W1 web shell.** Shared types and bodies as listed in section 4. The refresh
cookie is `rw_rt` (never readable by scripts); send `X-Raffwin: 1` on every
cookie request; `SIGNED_IN_FLAG` and `REFERRAL_STORAGE_KEY` for local storage.

**W2 player screens.** `Profile.hasPassword`, `emailVerified`, `signupChannel`;
the profile form sends only `fullName` and `username`; contact changes go
through the account contact routes. `LiveSnapshot.unreadInbox` is optional until
A2 fills it. `topupQuote` runs the same maths as the server.

**W3 admin screens.** `AdminMe` fields above, `PERMISSION_CATALOGUE`,
`DEFAULT_ROLES`, `IntegrationsResponse` (never shows a secret, only `hint`),
`PAYSTACK_WEBHOOK_NOTE`, `AlertsPage`, `broadcastBody` channels and
`smsInfo` for the page counter, `BOOKS_VS_EXPENSES`.

## 8. Seams (package F2)

Every place a later package plugs into already exists and is mounted. Fill in
your own files; do not edit `app.ts`, `server.ts`, `http/routes.ts`,
`http/middleware.ts`, `admin/routes.ts` or `services/worker.ts`. If one of
them must change, report it.

### Player routers (`apps/api/src/http/`)

Each file exports one function `(ctx) => Router`, mounted by `v1Routes` on its
own path, so paths inside are relative (`router.post('/login', ...)` is
`POST /v1/auth/login`). Security events and logs still name the full route.

| File | Function | Mounted at | Owner | Holds today |
| --- | --- | --- | --- | --- |
| `routes-auth.ts` | `authRoutes` | `/v1/auth` | A1 | `/telegram`, `/refresh`, `/logout`, moved unchanged |
| `routes-account.ts` | `accountRoutes` | `/v1/account` | A1 | nothing |
| `routes-public.ts` | `publicRoutes` | `/v1/public` (no sign-in) | A1 | nothing |
| `routes-inbox.ts` | `inboxRoutes` | `/v1/inbox` | A2 | nothing |
| `routes-topup.ts` | `topupRoutes` | `/v1/topup` | A3 | nothing |
| `paystack-webhook.ts` | `mountPaystackWebhook(ctx, app, limiter)` | `POST /paystack/webhook` | A3 | a stub answering 404 `NOT_FOUND`, like a missing path |

Helpers for these files: `requireAuth(ctx)`, `authOf(req)` and
`requestMeta(ctx, req)` from `http/middleware.ts`. A router mounted on its own
path may use `router.use(requireAuth(ctx))` at its top.

The webhook is mounted **before** `express.json()`, with
`express.raw({ type: () => true, limit: '64kb' })` already in place:
`req.body` is the raw `Buffer`. Replace `handlePaystackWebhook` in that file.

`requireAuth` now sets `sessions.last_used_at` on a session's first
authenticated request and moves it at most every 5 minutes after that (spec
8.1.3: a rotated-to session still null was never received).

### Rate limiters (`app.ts`, per IP, one minute window)

| Limit | Applies to |
| --- | --- |
| 300 (`rateLimits.global`) | all of `/v1` and all of `/admin/v1` |
| 20 (`rateLimits.auth`), one shared budget | `STRICT_AUTH_PATHS`: `/v1/auth/signup`, `/login`, `/reset`, `/claim`, `/code`, `/telegram` (and everything under them). `/v1/auth/refresh` and `/logout` are **not** in it (spec 8.1.1) |
| 20 each | `/v1/vouchers`, `/admin/v1/auth/ticket`, `/admin/v1/auth/web`, `/admin/v1/auth/reset` (request, check, complete), `/admin/v1/auth/device` |
| 600 (`rateLimits.webhook`) | `POST /paystack/webhook` only |

Name a new player sign-in route under one of the strict prefixes (for example
`/v1/auth/code/resend`), or it gets only the 300 a minute limit.

### Admin routers (`apps/api/src/admin/`)

Each file exports `(ctx) => Router`, mounted by `adminRoutes` on `/admin/v1`
**without a path of its own**, after `auditEveryRequest` (so every request is
audited with no work in the router) and in this order:

| File | Function | Paths | Owner | Holds today |
| --- | --- | --- | --- | --- |
| `routes-admin-auth.ts` | `adminAuthRoutes` | `/auth/*`, `/me`, `/me/*` | A4 | every sign-in, resume, logout, own password and device route, moved unchanged |
| `routes-admins.ts` | `adminsRoutes` | `/team*`, `/admins*`, `/users/:id/make-admin` (and `/users/:id/claim-link`, spec 8.4.6) | A4 | the team, at-risk and admin account routes, moved unchanged |
| `routes-roles.ts` | `rolesRoutes` | `/roles*`, `PUT /admins/:id/role` | A4 | nothing |
| `routes-books.ts` | `booksRoutes` | `/books/*` | A4 | nothing |
| `routes-broadcasts.ts` | `broadcastRoutes` | `/broadcasts*`, `/notifications`, `/engagement` | A2 | the broadcast, outbox and engagement routes, moved unchanged |
| `routes-integrations.ts` | `integrationsRoutes` | `/integrations*` | A2 | nothing |
| `routes-payments.ts` | `paymentsRoutes` | `/payments*` | A3 | nothing |

Because they share `/admin/v1`, **never call `r.use(middleware)` without a
path** in one of these files: it would run for every admin request that
reaches it, other packages' routes included. Put `authed` and `perm(...)` on
each route.

Helpers, from `admin/route-helpers.ts`:

```ts
const { authed, perm, adminId, isSuper, can, askOrRun } = adminRouteKit(ctx)
authed                       // requireAdmin
perm(permission)             // requirePermission: 403 FORBIDDEN + security event admin_forbidden
adminId(req)                 // the caller's admin id
isSuper(req)                 // role === 'super_admin'
can(req, permission)         // inline check on the caller's permission set
askOrRun(req, res, action, payload, reason)   // super admins act at once, others queue an approval
idParam(req)                 // :id as a uuid, else 404
uuid                         // z.string().uuid()
callerOf(req)                // { role, permissions } for can() and services
toMe(user, permissions, channel, trustedDevice)   // AdminMe after a sign-in
meOf(req)                    // AdminMe for the caller of an authed route
```

`adminOf(req)` (session.ts) now also carries `permissions: ReadonlySet<Permission>`,
loaded by `requireAdmin` with the session.

### Permissions: `can(caller, permission)` (`admin/permissions.ts`)

```ts
type Permission = AdminPermission            // @raffwin/shared/admin-web, 39 keys
const PERMISSIONS: readonly Permission[]     // = ADMIN_PERMISSIONS, catalogue order
interface PermissionCaller { role: AdminRole; permissions: ReadonlySet<Permission> }
rolePermissions(ctx, role): Promise<ReadonlySet<Permission>>   // the one source of a role's set
callerForRole(ctx, role): Promise<PermissionCaller>            // for an admin row loaded outside a request
can(caller, permission): boolean                               // caller.permissions.has(permission)
permissionList(set): Permission[]                              // catalogue order, for AdminMe.permissions
```

The catalogue now includes `roles.manage`, `integrations.manage`,
`payments.read`, `payments.manage`, `books.read`, `books.write`,
`alerts.receive` and `users.claim_link`. `rolePermissions` reads the built-in
roles exactly as migration 0028 seeded them (`DEFAULT_ROLES`, so finance also
holds `payments.read`, `books.read`, `books.write`, `alerts.receive`);
`super_admin` always gets every permission; any other key gets none. **A4**
makes `rolePermissions` read `admin_roles` (cached 10 s, invalidated on a role
write); it is async already, so no caller changes. Callers updated:
`requirePermission`, `decide` in `approvals.ts` (via `callerForRole`), the tag
rules in `tags.ts` (`TagActor` is now `{ id, telegramId } & PermissionCaller`)
and the three inline checks in `admin/routes.ts`.

### Queueing a message: `enqueue(db, input)` (`services/notify.ts`)

```ts
enqueue(db | tx, {
  userId, kind, text,          // text: Telegram HTML, already escaped
  title?, buttons?, link?,     // title: inbox heading and email subject; link: in-app path
  templateKey?, dedupeKey?, notBefore?, broadcastId?,
}): Promise<'queued' | 'duplicate' | 'unreachable'>
```

No Telegram id is passed. Today the body writes exactly one `telegram` row in
one statement, taking `telegram_id` from the `users` row, and writes nothing
(`'unreachable'`) for a player without one or an unknown id. **A2** rewrites
the body to write one row per reachable channel (spec 3.3); callers do not
change. The call sites in `draw.ts`, `transfers.ts`, `guard.ts` and
`approvals.ts` no longer check `telegramId` themselves, so they reach web
players once A2 is done. Two checks stay for A2 to decide:
`features-admin.ts addOverride` (keeps `notified: null` in its audit row for a
player without Telegram) and `referral-notices.ts reachableReferrer`. The
bulk inserts that bypass `enqueue` (`fanOutBatch`, `draw-reminders.ts`) are
unchanged.

### Background loops (`services/worker.ts`)

The three existing loops are unchanged. `HOOK_LOOPS` adds two more, each run
under its own advisory lock (`pg_try_advisory_xact_lock`, a process that
cannot get it skips that tick):

| Loop | Every | Lock | Tick (owner fills it in) |
| --- | --- | --- | --- |
| `outbound` | 1.5 s | `LOCK_KEYS.outboundSender` | `sendOutboundOnce(ctx)` in `services/messaging/outbound-loop.ts` (A2): `outbound_messages`, sms and email outbox rows, and `queueAlertDeliveries(ctx)` |
| `reconcile` | 60 s | `LOCK_KEYS.paymentReconcile` | `reconcileOnce(ctx)` in `services/topup/loop.ts` (A3) |

**Registering a loop:** fill in the tick function in your own file. It
receives the context and returns `Record<string, number>` (how many items each
outcome had); the worker logs the pass when any count is above zero, and logs
a thrown error and carries on. Tests call the tick directly and never start
the loops. A package that needs a loop that is not in this table asks for it
(one line in `HOOK_LOOPS`).

### Channels and start-up (`server.ts`)

`ctx.channels.telegram` (= `ctx.sendTelegram`) exists only with `BOT_TOKEN`;
without it there is no bot client, no webhook route and nothing is sent on
Telegram, and the API starts normally. `ctx.channels.sms` and
`ctx.channels.email` always exist in the server, built by
`termiiSender(ctx)` in `providers/termii.ts` and `zeptoMailSender(ctx)` in
`providers/zeptomail.ts` (**A2**). Today both reject every send with
`ProviderError('not_configured')`; decide whether a channel works from the
integration settings (`getTermii`, `getZeptoMail`), not from whether the slot
is set. Tests install the fakes from `lib/channels.ts` as before.

The server's logger adds the spec 8.1.16 wildcards `*.password`,
`*.newPassword`, `*.code`, `*.token`, `*.apiKey`, `*.api_key`, `*.secretKey`
to `REDACT_PATHS` from `lib/logger.ts`.
