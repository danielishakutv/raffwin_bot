/**
 * Admin sign-in in a browser: the decision of 17 Oct, made independent of
 * Telegram on 17 Dec (spec 4.1, 8.4.1 and 8.4.3). The same three secrets
 * (master password, admin username, admin password), then a second step that
 * depends on what the admin has, strongest first:
 *
 *   totp      an authenticator app is confirmed: its 6-digit code (replay-
 *             protected by totp_last_step), or one of the ten recovery codes;
 *   email     the admin has an email on record and ZeptoMail is switched on:
 *             a 6-digit code by email (a right code also marks the address
 *             verified). If the send fails and the bot can reach the admin,
 *             the code goes by Telegram instead;
 *   telegram  the bot is configured and the admin's Telegram account is bound:
 *             the code by Telegram, as before (lets the current owner in on
 *             day one);
 *   enrol     none of the above, and the admin has never completed a sign-in
 *             or was reset from the server shell (admin:reset-2fa): set up an
 *             authenticator now, and its first code finishes the sign-in.
 * Any other admin with no deliverable second step gets 409 NOT_READY naming
 * the cause.
 *
 *   POST /auth/web/start   secrets -> challenge { method, sentTo?, enrol? } (5 minutes; 10 to enrol)
 *   POST /auth/web/verify  challenge + code or recovery code -> bearer token, channel 'browser'
 *
 * Every refusal gets one generic answer, a security event (kind admin_web_*)
 * and an audit row. Both argon2 checks always run, with a dummy hash for an
 * unknown username, so the response time does not say which secret was wrong.
 *
 * Limits:
 *  - 10 admin_web_* events per connection per hour (an IPv4 address, or an
 *    IPv6 /64, since one host usually holds a whole /64);
 *  - 5 failed sign-ins naming a username in the last hour lock it. Real and
 *    unknown usernames lock by the same rule, read from the security events
 *    (admin_users.failed_logins and locked_until are display only), so a lock
 *    reveals nothing about who exists;
 *  - 5 wrong codes burn a challenge; 5 challenges per admin per hour; 10 wrong
 *    codes for one admin in an hour, across challenges and methods, close
 *    browser sign-in for that admin for the hour.
 *
 * Each attempt runs in one transaction that first takes advisory locks on the
 * connection and on the username (always in that order), then reads the
 * counts, checks, and records the failure before committing. Concurrent
 * attempts therefore queue, and none is evaluated on counts that miss another.
 * Every write inside goes through that transaction, so a waiting attempt never
 * needs a second pool connection from the one holding the lock: whatever must
 * be read through ctx.db (whether email is set up) is read before it starts.
 */
import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { and, eq, gt, gte, isNull, like, sql } from 'drizzle-orm'
import type { Request } from 'express'
import { webLoginStartBody, webLoginVerifyBody } from '@raffwin/shared/admin-schemas'
import type { AdminWebLoginChallenge } from '@raffwin/shared/admin-types'
import type { AdminSecondStep } from '@raffwin/shared/admin-web'
import { maskEmail } from '@raffwin/shared'
import type { AppContext, RequestMeta } from '../context'
import { adminUsers, adminWebLogins, securityEvents, type AdminUserRow } from '../db/schema'
import { newTotpSecret, otpauthUri, verifyTotp } from '../lib/admin-crypto'
import { isProviderError } from '../lib/channels'
import { hashIp, sameHex, sha256Hex } from '../lib/crypto'
import { HttpError } from '../lib/http-error'
import { requestMeta } from '../http/middleware'
import type { Tx } from '../services/ledger'
import { appendAudit } from './audit'
import { registerDevice } from './devices'
import { adminEmailReady, emailAdmin, hashPassword, openSession, telegramAdmin, verifyPassword, type AdminLogin } from './session'
import { masterHashOf } from './password-reset'
import { checkTotp, confirmAuthenticator, dataKey, isEnrolled, openSecret, sealSecret, spendRecoveryCode, totpAccount } from './totp'

export const CODE_MINUTES = 5
/** Scanning a QR code and typing the first code takes longer than reading a code */
export const ENROL_MINUTES = 10
const MAX_CODE_ATTEMPTS = 5
const MAX_FAILED_LOGINS = 5
const LOCK_MINUTES = 60
/** admin_web_* security events from one connection in the last hour before it is refused outright */
export const IP_EVENTS_PER_HOUR = 10
/** Challenges (codes sent, authenticator prompts) for one admin in the last hour; the next start is refused */
export const CODES_PER_ADMIN_PER_HOUR = 5
/** Wrong codes for one admin in the last hour, across challenges, that close browser sign-in for the hour */
export const WRONG_CODES_PER_ADMIN_PER_HOUR = 10
/** Namespace of this file's pg_advisory_xact_lock keys (features-admin uses 727201) */
const WEB_LOCK_SPACE = 727210

const GENERIC = 'Those details are not right.'
const LOCKED = 'Too many failed sign-ins for this admin. Wait an hour and try again.'
const IP_LIMITED = 'Too many sign-in attempts from this connection. Wait an hour and try again.'
const CODES_LIMITED = 'Too many sign-in codes were asked for this admin in the last hour. Wait an hour and try again.'
const CODE_LOCKED = 'Too many wrong codes for this admin. Sign-in is closed for an hour; change your password if this was not you.'
const CODE_GONE = 'That code has expired or was already used. Sign in again for a new code.'
/** Every secret was right but nothing can carry a second step to this admin (spec 8.4.3) */
const NO_SECOND_STEP = {
  no_key: 'This server cannot store an authenticator yet (ADMIN_DATA_KEY is missing). Ask whoever runs the server to add it.',
  nothing:
    'There is no way to send you a sign-in code: add an email to your account or set up an authenticator app. Ask a super admin, or run admin:reset-2fa on the server to set up an authenticator at your next sign-in.',
} as const
let dummyHash: Promise<string> | null = null
/** A real argon2id hash (same cost as real ones) of a random secret, checked when the username is unknown */
function dummyPasswordHash(): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(24).toString('base64url')).catch((error: unknown) => {
    dummyHash = null
    throw error
  })
  return dummyHash
}

function codeHash(challengeId: string, code: string): string {
  return sha256Hex(`${challengeId}:${code}`)
}

/** "@ada***" from the bound Telegram username, or a neutral phrase when there is none */
export function maskedTelegram(telegramUsername: string | null): string {
  if (!telegramUsername || !/^[a-z0-9_]{3,32}$/i.test(telegramUsername)) return 'your Telegram'
  return `@${telegramUsername.slice(0, 3)}***`
}

/**
 * Usernames that match no admin are recorded only as a salted hash: people
 * type passwords into the username field, and security events are readable
 * by every admin role.
 */
function usernameKey(ctx: AppContext, handle: string): string {
  return sha256Hex(`${ctx.config.IP_HASH_SALT}:admin-username:${handle}`).slice(0, 32)
}

/** The first four groups of an IPv6 address, normalised ("2001:db8:0:1"); null for IPv4 and IPv4-mapped */
export function ipv6Prefix64(ip: string | undefined): string | null {
  const addr = (ip ?? '').split('%')[0] ?? ''
  if (isIP(addr) !== 6 || /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(addr)) return null
  const [head = '', tail] = addr.split('::')
  const h = head ? head.split(':') : []
  let groups = h
  if (tail !== undefined) {
    const t = tail ? tail.split(':') : []
    // A dotted IPv4 tail fills two groups
    const used = h.length + t.length + (addr.includes('.') ? 1 : 0)
    groups = [...h, ...Array<string>(8 - used).fill('0'), ...t]
  }
  return groups
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(':')
}

/**
 * What the per-connection limit counts by: the IP hash, or for IPv6 a hash of
 * its /64, since rotating through one host's /64 is free. Stored as
 * details.ipKey on every admin_web_* event; ip_hash keeps the exact address.
 */
function ipKeyOf(ctx: AppContext, req: Request, meta: RequestMeta): string | null {
  const prefix = ipv6Prefix64(req.ip)
  return prefix ? hashIp(`${prefix}::/64`, ctx.config.IP_HASH_SALT) : meta.ipHash
}

interface WebMeta extends RequestMeta {
  ipKey: string | null
}

/** Queues this transaction behind any other attempt holding the same name, until commit */
async function lockName(tx: Tx, name: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${WEB_LOCK_SPACE}, hashtext(${name}))`)
}

const lockConnection = (tx: Tx, meta: WebMeta) => lockName(tx, `admin-web-ip:${meta.ipKey ?? 'none'}`)
const lockUsername = (tx: Tx, key: string) => lockName(tx, `admin-web-user:${key}`)

/**
 * A security event written in the attempt's own transaction. Unlike
 * recordSecurityEvent, a failed insert fails the attempt: these rows are what
 * the limits count, so an unrecorded failure would be a free guess.
 */
async function webEvent(
  ctx: AppContext,
  tx: Tx,
  meta: WebMeta,
  kind: string,
  severity: 'medium' | 'high' | 'critical',
  details: Record<string, unknown>,
  actionTaken: 'none' | 'blocked' = 'blocked',
): Promise<void> {
  const row: typeof securityEvents.$inferInsert = {
    severity,
    category: 'admin',
    kind,
    fingerprint: `${meta.ipHash ?? 'noip'}:admin:${meta.route}`,
    ipHash: meta.ipHash,
    route: meta.route,
    requestId: meta.requestId,
    details: { ...details, ipKey: meta.ipKey },
    actionTaken,
  }
  ctx.log.warn({ securityEvent: row }, `security event: ${kind}`)
  await tx.insert(securityEvents).values(row)
}

/** Audits in its own transaction; audit trouble is logged and never hides the real outcome. */
async function auditWeb(
  ctx: AppContext,
  entry: { adminId: string | null; action: string; details: Record<string, unknown>; ipHash: string | null },
): Promise<void> {
  try {
    await ctx.db.transaction((tx) =>
      appendAudit(tx, {
        adminId: entry.adminId,
        action: entry.action,
        targetType: 'admin',
        targetId: entry.adminId ?? undefined,
        after: entry.details,
        ipHash: entry.ipHash,
      }),
    )
  } catch (error) {
    ctx.log.error({ err: error, entry }, 'could not write browser admin sign-in to the audit log')
  }
}

const hourAgo = (ctx: AppContext) => new Date(ctx.now() - LOCK_MINUTES * 60_000)

/** admin_web_* security events from this connection in the last hour (refusals and codes sent alike). */
async function recentWebEvents(ctx: AppContext, tx: Tx, ipKey: string | null): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(securityEvents)
    .where(
      and(
        gte(securityEvents.occurredAt, hourAgo(ctx)),
        like(securityEvents.kind, 'admin\\_web\\_%'),
        // Events from before ipKey was recorded count by their exact address
        ipKey ? sql`coalesce(${securityEvents.details}->>'ipKey', ${securityEvents.ipHash}) = ${ipKey}` : isNull(securityEvents.ipHash),
      ),
    )
  return row?.n ?? 0
}

/** Failed sign-ins naming this username in the last hour, the one lock rule for real and unknown names alike. */
async function recentUsernameFailures(ctx: AppContext, tx: Tx, key: string): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(securityEvents)
    .where(
      and(
        gte(securityEvents.occurredAt, hourAgo(ctx)),
        like(securityEvents.kind, 'admin\\_web\\_login\\_%'),
        // Attempts while locked do not count, or the lock would slide for as long as someone keeps trying;
        // unbound and no_second_step mean every secret was right
        sql`${securityEvents.kind} not in ('admin_web_login_locked', 'admin_web_login_unbound', 'admin_web_login_no_second_step')`,
        sql`${securityEvents.details}->>'usernameKey' = ${key}`,
      ),
    )
  return row?.n ?? 0
}

/** Codes sent to this admin in the last hour (every challenge row is one code). */
async function recentCodes(ctx: AppContext, tx: Tx, adminId: string): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(adminWebLogins)
    .where(and(eq(adminWebLogins.adminId, adminId), gte(adminWebLogins.createdAt, hourAgo(ctx))))
  return row?.n ?? 0
}

/** Wrong codes for this admin in the last hour across all challenges, and whether they closed sign-in. */
async function recentWrongCodes(ctx: AppContext, tx: Tx, adminId: string): Promise<{ n: number; lockedOut: boolean }> {
  const [row] = await tx
    .select({
      n: sql<number>`count(*)::int`,
      lockedOut: sql<boolean>`coalesce(bool_or(${securityEvents.details}->>'lockedOut' = 'true'), false)`,
    })
    .from(securityEvents)
    .where(
      and(
        gte(securityEvents.occurredAt, hourAgo(ctx)),
        eq(securityEvents.kind, 'admin_web_code_wrong_code'),
        sql`${securityEvents.details}->>'adminId' = ${adminId}`,
      ),
    )
  return { n: row?.n ?? 0, lockedOut: row?.lockedOut ?? false }
}

/** Which second step this admin gets now (spec 4.1 with 8.4.1 and 8.4.3), or why there is none */
function chooseSecondStep(
  ctx: AppContext,
  a: AdminUserRow,
  emailOn: boolean,
): { method: AdminSecondStep } | { method: null; cause: keyof typeof NO_SECOND_STEP } {
  if (isEnrolled(a)) return { method: 'totp' }
  if (a.email && emailOn) return { method: 'email' }
  if (ctx.sendTelegram && a.telegramId !== null) return { method: 'telegram' }
  if (a.lastLoginAt === null || a.enrolAllowed) return dataKey(ctx) ? { method: 'enrol' } : { method: null, cause: 'no_key' }
  return { method: null, cause: 'nothing' }
}

type StartOutcome =
  | { kind: 'ip_limited' }
  | { kind: 'locked'; adminId: string | null }
  | { kind: 'failed'; adminId: string | null; reason: string; locked: boolean }
  | { kind: 'codes_limited' | 'code_locked'; adminId: string }
  | { kind: 'no_second_step'; adminId: string; cause: keyof typeof NO_SECOND_STEP }
  | { kind: 'challenge'; admin: AdminUserRow; challengeId: string; method: AdminSecondStep; code: string | null; enrolSecret: string | null; expiresAt: number }

/**
 * Step 1: the three secrets. On success the challenge says how the second
 * step is done; for email and telegram a 6-digit code has been sent.
 */
export async function startWebLogin(ctx: AppContext, req: Request): Promise<AdminWebLoginChallenge> {
  const masterHash = await masterHashOf(ctx)
  if (!masterHash) {
    throw new HttpError('NOT_READY', 'Admin sign-in is switched off on this server: no master password is set. Ask whoever runs the server.')
  }
  const body = webLoginStartBody.parse(req.body)
  const base = requestMeta(ctx, req)
  const meta: WebMeta = { ...base, ipKey: ipKeyOf(ctx, req, base) }
  const handle = body.username.trim().toLowerCase()
  const key = usernameKey(ctx, handle)
  const dummy = await dummyPasswordHash()
  // Read before the transaction: it goes through ctx.db (see the note at the top)
  const emailOn = await adminEmailReady(ctx)

  const outcome = await ctx.db.transaction(async (tx): Promise<StartOutcome> => {
    await lockConnection(tx, meta)
    await lockUsername(tx, key)
    if ((await recentWebEvents(ctx, tx, meta.ipKey)) >= IP_EVENTS_PER_HOUR) {
      await webEvent(ctx, tx, meta, 'admin_web_rate_limited', 'high', { step: 'start' })
      return { kind: 'ip_limited' }
    }

    const [found] = await tx.select().from(adminUsers).where(eq(adminUsers.username, handle))
    const admin: AdminUserRow | null = found ?? null
    const who = admin ? { adminId: admin.id } : {}
    const nameFailures = await recentUsernameFailures(ctx, tx, key)
    if (nameFailures >= MAX_FAILED_LOGINS) {
      await webEvent(ctx, tx, meta, 'admin_web_login_locked', 'high', { ...who, usernameKey: key })
      return { kind: 'locked', adminId: admin?.id ?? null }
    }

    // Everything below runs whatever the username: both argon2 checks
    const [masterOk, passwordOk] = await Promise.all([
      verifyPassword(masterHash, body.master),
      verifyPassword(admin?.passwordHash ?? dummy, body.password),
    ])
    const now = ctx.now()
    const reason = !masterOk
      ? 'master_password'
      : !admin
        ? 'unknown_username'
        : admin.status !== 'active'
          ? 'admin_disabled'
          : !passwordOk
            ? admin.passwordHash
              ? 'password'
              : 'no_password'
            : null
    if (reason) {
      const failedInARow = nameFailures + 1
      const lockedNow = failedInARow >= MAX_FAILED_LOGINS
      if (admin) {
        // For the admin screens only: the lock itself is the event count above
        await tx
          .update(adminUsers)
          .set({
            failedLogins: failedInARow,
            ...(lockedNow ? { lockedUntil: new Date(now + LOCK_MINUTES * 60_000) } : {}),
            updatedAt: sql`now()`,
          })
          .where(eq(adminUsers.id, admin.id))
      }
      await webEvent(ctx, tx, meta, `admin_web_login_${reason}`, lockedNow ? 'critical' : 'high', {
        ...who,
        usernameKey: key,
        failedInARow,
        locked: lockedNow,
      })
      return { kind: 'failed', adminId: admin?.id ?? null, reason, locked: lockedNow }
    }
    const a = admin as AdminUserRow

    // Every secret was right. Is there a second step that can reach this admin?
    const step = chooseSecondStep(ctx, a, emailOn)
    if (step.method === null) {
      await webEvent(ctx, tx, meta, 'admin_web_login_no_second_step', 'medium', { adminId: a.id, cause: step.cause })
      return { kind: 'no_second_step', adminId: a.id, cause: step.cause }
    }
    if ((await recentWrongCodes(ctx, tx, a.id)).lockedOut) {
      await webEvent(ctx, tx, meta, 'admin_web_code_locked', 'high', { adminId: a.id, step: 'start' })
      return { kind: 'code_locked', adminId: a.id }
    }
    const codes = await recentCodes(ctx, tx, a.id)
    if (codes >= CODES_PER_ADMIN_PER_HOUR) {
      await webEvent(ctx, tx, meta, 'admin_web_codes_limited', 'high', { adminId: a.id, codesLastHour: codes })
      return { kind: 'codes_limited', adminId: a.id }
    }

    const challengeId = randomUUID()
    const sends = step.method === 'email' || step.method === 'telegram'
    const code = sends ? String(randomInt(0, 1_000_000)).padStart(6, '0') : null
    const enrolSecret = step.method === 'enrol' ? newTotpSecret() : null
    const expiresAt = now + (step.method === 'enrol' ? ENROL_MINUTES : CODE_MINUTES) * 60_000
    // Only the newest challenge works: any earlier open one of this admin ends now
    await tx
      .update(adminWebLogins)
      .set({ expiresAt: new Date(now) })
      .where(and(eq(adminWebLogins.adminId, a.id), isNull(adminWebLogins.usedAt), gt(adminWebLogins.expiresAt, new Date(now))))
    await tx.insert(adminWebLogins).values({
      id: challengeId,
      adminId: a.id,
      method: step.method,
      codeHash: code ? codeHash(challengeId, code) : null,
      // Sealed with ADMIN_DATA_KEY: the offered secret becomes the admin's only on a right first code
      enrolSecretEnc: enrolSecret ? sealSecret(ctx, enrolSecret) : null,
      sentTo: step.method === 'email' ? maskEmail(a.email as string) : step.method === 'telegram' ? maskedTelegram(a.telegramUsername) : null,
      ipHash: meta.ipHash,
      userAgent: meta.userAgent?.slice(0, 400) ?? null,
      expiresAt: new Date(expiresAt),
    })
    await appendAudit(tx, {
      adminId: a.id,
      action: 'admin.web.challenge',
      targetType: 'admin',
      targetId: a.id,
      after: { challengeId, method: step.method },
      ipHash: meta.ipHash,
    })
    return { kind: 'challenge', admin: a, challengeId, method: step.method, code, enrolSecret, expiresAt }
  })

  if (outcome.kind !== 'challenge') {
    const adminId = outcome.kind === 'ip_limited' ? null : outcome.adminId
    const reason = outcome.kind === 'ip_limited' ? 'ip_rate_limited' : outcome.kind === 'failed' ? outcome.reason : outcome.kind
    const details = {
      step: 'start',
      reason,
      ...(outcome.kind === 'failed' ? { locked: outcome.locked } : {}),
      ...(outcome.kind === 'no_second_step' ? { cause: outcome.cause } : {}),
    }
    await auditWeb(ctx, { adminId, action: 'admin.web.failed', details, ipHash: meta.ipHash })
    switch (outcome.kind) {
      case 'ip_limited':
        throw new HttpError('RATE_LIMITED', IP_LIMITED)
      case 'locked':
        throw new HttpError('RATE_LIMITED', LOCKED)
      case 'code_locked':
        throw new HttpError('RATE_LIMITED', CODE_LOCKED)
      case 'codes_limited':
        throw new HttpError('RATE_LIMITED', CODES_LIMITED)
      case 'no_second_step':
        throw new HttpError('NOT_READY', NO_SECOND_STEP[outcome.cause])
      default:
        throw new HttpError('AUTH_INVALID', GENERIC)
    }
  }

  const { admin: a, challengeId, expiresAt } = outcome
  let method = outcome.method
  let sentTo: string | undefined
  if (outcome.code) {
    const delivered = await deliverCode(ctx, meta, a, challengeId, outcome.code, method as 'email' | 'telegram')
    method = delivered.method
    sentTo = delivered.sentTo
  }
  // Recorded on purpose: someone holding all three secrets is worth an admin's attention,
  // and it counts toward this connection's hourly limit, which also caps codes sent from here
  await ctx.db.transaction((tx) =>
    webEvent(ctx, tx, meta, outcome.code ? 'admin_web_code_sent' : 'admin_web_second_step', 'medium', { adminId: a.id, challengeId, method }, 'none'),
  )
  return {
    challengeId,
    expiresAt,
    method,
    ...(sentTo ? { sentTo } : {}),
    ...(outcome.enrolSecret ? { enrol: { secret: outcome.enrolSecret, otpauthUri: otpauthUri(outcome.enrolSecret, totpAccount(a)) } } : {}),
  }
}

/** Ends a challenge whose code could not be delivered */
async function expireChallenge(ctx: AppContext, challengeId: string): Promise<void> {
  await ctx.db.update(adminWebLogins).set({ expiresAt: new Date(ctx.now()) }).where(eq(adminWebLogins.id, challengeId))
}

/**
 * Sends the code by email, or by Telegram. An email that fails with a
 * ProviderError goes by Telegram instead when the bot can reach the admin
 * (spec 8.4.1); the challenge row is moved to 'telegram' so the "sent to"
 * line and the audit say where it really went.
 */
async function deliverCode(
  ctx: AppContext,
  meta: WebMeta,
  a: AdminUserRow,
  challengeId: string,
  code: string,
  method: 'email' | 'telegram',
): Promise<{ method: 'email' | 'telegram'; sentTo: string }> {
  const telegramText = `Browser admin sign-in code: <b>${code}</b>\nValid ${CODE_MINUTES} minutes. If this was not you, do nothing and change your password: someone knows it.`
  if (method === 'email') {
    try {
      await emailAdmin(ctx, {
        adminId: a.id,
        to: a.email as string,
        toName: a.name,
        subject: `Your Raffle Win admin sign-in code: ${code}`,
        text: `Your admin sign-in code is ${code}. It works for ${CODE_MINUTES} minutes.\n\nIf you did not just sign in, do nothing and change your password: someone knows it.`,
        purpose: 'admin_code',
        refType: 'admin_web_login',
        refId: challengeId,
      })
      return { method: 'email', sentTo: maskEmail(a.email as string) }
    } catch (error) {
      const kind = isProviderError(error) ? error.kind : 'unknown'
      ctx.log.warn({ err: error, adminId: a.id, kind }, 'admin sign-in code: the email could not be sent')
      await auditWeb(ctx, { adminId: a.id, action: 'admin.web.code_undelivered', details: { challengeId, channel: 'email', kind }, ipHash: meta.ipHash })
      if (!isProviderError(error) || !ctx.sendTelegram || a.telegramId === null) {
        await expireChallenge(ctx, challengeId)
        throw new HttpError('NOT_READY', 'The sign-in code could not be emailed to you. Try again in a minute.', undefined, { status: 502 })
      }
      const sentTo = maskedTelegram(a.telegramUsername)
      await ctx.db.update(adminWebLogins).set({ method: 'telegram', sentTo }).where(eq(adminWebLogins.id, challengeId))
    }
  }
  try {
    await telegramAdmin(ctx, { adminId: a.id, telegramId: a.telegramId as number, text: telegramText, html: true, purpose: 'admin_code', refType: 'admin_web_login', refId: challengeId })
  } catch (error) {
    ctx.log.error({ err: error, adminId: a.id }, 'browser admin sign-in: the bot could not deliver the code')
    await expireChallenge(ctx, challengeId)
    await auditWeb(ctx, {
      adminId: a.id,
      action: 'admin.web.code_undelivered',
      details: { challengeId, channel: 'telegram', error: (error instanceof Error ? error.message : String(error)).slice(0, 300) },
      ipHash: meta.ipHash,
    })
    throw new HttpError('SERVER_ERROR', 'The bot could not message your Telegram account. Open the bot, press Start, then try again.')
  }
  return { method: 'telegram', sentTo: maskedTelegram(a.telegramUsername) }
}

type VerifyOutcome =
  | { kind: 'ok'; admin: AdminUserRow; token: string; expiresAt: number; deviceToken: string | null; recoveryCodes: string[] | null }
  | { kind: 'ip_limited' }
  | { kind: 'wrong_code'; adminId: string; attemptsLeft: number; lockedOut: boolean }
  | { kind: 'unknown' | 'used' | 'expired' | 'burned' | 'admin_unavailable' | 'code_locked'; adminId: string | null }

type Answer = { code: string } | { recoveryCode: string }

/** Step 2: the code (or a recovery code). Unused, unexpired, fewer than 5 wrong tries -> a browser session. */
export async function verifyWebLogin(ctx: AppContext, req: Request): Promise<AdminLogin> {
  const body = webLoginVerifyBody.parse(req.body)
  const answer: Answer = body.recoveryCode !== undefined ? { recoveryCode: body.recoveryCode } : { code: body.code as string }
  const base = requestMeta(ctx, req)
  const meta: WebMeta = { ...base, ipKey: ipKeyOf(ctx, req, base) }
  const now = ctx.now()

  const result = await ctx.db.transaction(async (tx): Promise<VerifyOutcome> => {
    await lockConnection(tx, meta)
    if ((await recentWebEvents(ctx, tx, meta.ipKey)) >= IP_EVENTS_PER_HOUR) {
      await webEvent(ctx, tx, meta, 'admin_web_rate_limited', 'high', { step: 'verify' })
      return { kind: 'ip_limited' }
    }
    const outcome = await checkCode(ctx, tx, meta, body.challengeId, answer, now, body.rememberDevice)
    if (outcome.kind === 'ok') return outcome
    const details = {
      challengeId: body.challengeId,
      adminId: outcome.adminId,
      ...('recoveryCode' in answer ? { recovery: true } : {}),
      ...(outcome.kind === 'wrong_code' ? { attemptsLeft: outcome.attemptsLeft, lockedOut: outcome.lockedOut } : {}),
    }
    const critical = outcome.kind === 'wrong_code' && outcome.lockedOut
    await webEvent(ctx, tx, meta, `admin_web_code_${outcome.kind}`, critical ? 'critical' : 'high', details)
    return outcome
  })

  if (result.kind === 'ok') {
    return { admin: result.admin, token: result.token, expiresAt: result.expiresAt, deviceToken: result.deviceToken, ...(result.recoveryCodes ? { recoveryCodes: result.recoveryCodes } : {}) }
  }
  if (result.kind === 'ip_limited') {
    await auditWeb(ctx, { adminId: null, action: 'admin.web.failed', details: { step: 'verify', reason: 'ip_rate_limited' }, ipHash: meta.ipHash })
    throw new HttpError('RATE_LIMITED', IP_LIMITED)
  }

  const details = { challengeId: body.challengeId, ...(result.kind === 'wrong_code' ? { attemptsLeft: result.attemptsLeft, lockedOut: result.lockedOut } : {}) }
  await auditWeb(ctx, { adminId: result.adminId, action: 'admin.web.failed', details: { step: 'verify', reason: result.kind, ...details }, ipHash: meta.ipHash })
  if (result.kind === 'code_locked') throw new HttpError('RATE_LIMITED', CODE_LOCKED)
  if (result.kind === 'wrong_code') {
    if (result.lockedOut) throw new HttpError('RATE_LIMITED', CODE_LOCKED)
    throw new HttpError(
      'AUTH_INVALID',
      result.attemptsLeft > 0 ? 'That code is not right.' : 'That code is not right, and that was the last try. Sign in again for a new code.',
    )
  }
  throw new HttpError('AUTH_INVALID', CODE_GONE)
}

/**
 * Whether the answer is right for this challenge, given the locked admin row.
 * Returns the second step the session records, or null for a wrong answer.
 * A TOTP code moves totp_last_step (replay protection) and a recovery code is
 * spent, both in the caller's transaction, so a failed sign-in after them
 * rolls those back too.
 */
async function answerIsRight(
  ctx: AppContext,
  tx: Tx,
  c: typeof adminWebLogins.$inferSelect,
  admin: AdminUserRow,
  answer: Answer,
  now: number,
): Promise<{ step: AdminSecondStep | 'recovery'; enrolStep?: number } | null> {
  if ('recoveryCode' in answer) {
    // Recovery codes stand in for the authenticator, so they work only where it is asked for
    if (c.method !== 'totp' || !isEnrolled(admin)) return null
    return (await spendRecoveryCode(tx, admin.id, answer.recoveryCode, new Date(now))) ? { step: 'recovery' } : null
  }
  switch (c.method) {
    case 'totp':
      return (await checkTotp(ctx, tx, admin, answer.code)) ? { step: 'totp' } : null
    case 'enrol': {
      if (!c.enrolSecretEnc) return null
      const step = verifyTotp(openSecret(ctx, c.enrolSecretEnc), answer.code, now, null)
      return step === null ? null : { step: 'enrol', enrolStep: step }
    }
    default:
      // email or telegram: the code that was sent
      return c.codeHash !== null && sameHex(c.codeHash, codeHash(c.id, answer.code)) ? { step: c.method } : null
  }
}

/** The challenge checks, inside verify's transaction once the connection lock is held. */
async function checkCode(
  ctx: AppContext,
  tx: Tx,
  meta: WebMeta,
  challengeId: string,
  answer: Answer,
  now: number,
  rememberDevice: boolean,
): Promise<Exclude<VerifyOutcome, { kind: 'ip_limited' }>> {
  // The admin's username lock too, so starts and verifies for one admin count each other's codes
  const [owner] = await tx
    .select({ adminId: adminWebLogins.adminId, username: adminUsers.username })
    .from(adminWebLogins)
    .leftJoin(adminUsers, eq(adminUsers.id, adminWebLogins.adminId))
    .where(eq(adminWebLogins.id, challengeId))
  if (!owner) return { kind: 'unknown', adminId: null }
  await lockUsername(tx, owner.username ? usernameKey(ctx, owner.username) : `admin:${owner.adminId}`)

  const [c] = await tx.select().from(adminWebLogins).where(eq(adminWebLogins.id, challengeId)).for('update')
  if (!c) return { kind: 'unknown', adminId: null }
  const wrong = await recentWrongCodes(ctx, tx, c.adminId)
  if (wrong.lockedOut) return { kind: 'code_locked', adminId: c.adminId }
  if (c.usedAt) return { kind: 'used', adminId: c.adminId }
  if (c.expiresAt.getTime() <= now) return { kind: 'expired', adminId: c.adminId }
  if (c.attempts >= MAX_CODE_ATTEMPTS) return { kind: 'burned', adminId: c.adminId }
  const [admin] = await tx.select().from(adminUsers).where(eq(adminUsers.id, c.adminId)).for('update')
  // Enrolling is only for an admin who still has no authenticator (another sign-in may have set one up meanwhile)
  if (!admin || admin.status !== 'active' || (c.method === 'enrol' && isEnrolled(admin))) return { kind: 'admin_unavailable', adminId: c.adminId }

  const right = await answerIsRight(ctx, tx, c, admin, answer, now)
  if (!right) {
    const attempts = c.attempts + 1
    await tx.update(adminWebLogins).set({ attempts }).where(eq(adminWebLogins.id, c.id))
    const lockedOut = wrong.n + 1 >= WRONG_CODES_PER_ADMIN_PER_HOUR
    if (lockedOut) {
      // No challenge of this admin works while browser sign-in is closed
      await tx
        .update(adminWebLogins)
        .set({ expiresAt: new Date(now) })
        .where(and(eq(adminWebLogins.adminId, c.adminId), isNull(adminWebLogins.usedAt), gt(adminWebLogins.expiresAt, new Date(now))))
    }
    return { kind: 'wrong_code', adminId: c.adminId, attemptsLeft: MAX_CODE_ATTEMPTS - attempts, lockedOut }
  }

  await tx.update(adminWebLogins).set({ usedAt: new Date(now) }).where(eq(adminWebLogins.id, c.id))
  await tx
    .update(adminUsers)
    .set({
      lastLoginAt: new Date(now),
      failedLogins: 0,
      // A code typed back from the inbox proves the address (spec 8.4.1)
      ...(right.step === 'email' && admin.emailVerifiedAt === null ? { emailVerifiedAt: new Date(now) } : {}),
      updatedAt: sql`now()`,
    })
    .where(eq(adminUsers.id, admin.id))
  let recoveryCodes: string[] | null = null
  if (right.step === 'enrol' && c.enrolSecretEnc && right.enrolStep !== undefined) {
    recoveryCodes = await confirmAuthenticator(tx, admin.id, c.enrolSecretEnc, right.enrolStep, new Date(now))
    await appendAudit(tx, { adminId: admin.id, action: 'admin.totp.enrol', targetType: 'admin', targetId: admin.id, after: { via: 'sign_in', challengeId: c.id, recoveryCodes: recoveryCodes.length }, ipHash: meta.ipHash })
  }
  if (right.step === 'recovery') {
    await appendAudit(tx, { adminId: admin.id, action: 'admin.recovery_code.used', targetType: 'admin', targetId: admin.id, after: { challengeId: c.id }, ipHash: meta.ipHash })
  }
  const device = rememberDevice ? await registerDevice(ctx, tx, { admin, channel: 'browser', userAgent: meta.userAgent, ipHash: meta.ipHash }) : null
  const session = await openSession(ctx, tx, {
    admin,
    channel: 'browser',
    deviceId: device?.deviceId ?? null,
    ipHash: meta.ipHash,
    userAgent: meta.userAgent,
    secondStep: right.step,
    auditAfter: { channel: 'browser', challengeId: c.id, secondStep: right.step, deviceTrusted: !!device },
  })
  return { kind: 'ok', admin, ...session, deviceToken: device?.token ?? null, recoveryCodes }
}
