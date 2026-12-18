/**
 * The password and authenticator checks an admin passes from inside a
 * session (ADM-2): POST /me/password, /me/email/start, /me/totp/start and
 * /me/totp/disable. Without a limit, a stolen session token would be an
 * unlimited oracle for the admin's password and then for their authenticator
 * code, and each wrong password costs an argon2 run.
 *
 * Wrong answers are the security events those routes already record (kinds
 * in WRONG_ANSWER_KINDS, details.adminId). Five in an hour for one admin end
 * the session that gave the fifth and refuse every further check for the rest
 * of the hour, from any session, with the same rule as the sign-in's
 * WRONG_CODES_PER_ADMIN_PER_HOUR. Checks for one admin run one at a time
 * (advisory lock), so parallel guesses cannot all slip in under the count.
 *
 * The lock is a try-lock: a second check for the same admin while one runs is
 * answered 429 at once rather than queued. The check itself reads and writes
 * through other pooled connections, so a queue of waiters (each holding a
 * connection) as long as the pool would leave the holder without one, and
 * every request on the server would stall behind it (18 Dec 2026).
 */
import { and, eq, gte, inArray, isNull, sql } from 'drizzle-orm'
import type { AppContext, RequestMeta } from '../context'
import { adminSessions, securityEvents } from '../db/schema'
import { HttpError } from '../lib/http-error'
import { LOCK_KEYS, withTryLock } from '../lib/locks'
import { recordSecurityEvent } from '../lib/security-events'

/** Wrong passwords and codes per admin per hour before the checks close */
export const WRONG_SECRETS_PER_ADMIN_PER_HOUR = 5
const HOUR_MS = 3_600_000

/** The security events that count as a wrong answer here */
export const WRONG_ANSWER_KINDS = [
  'admin_password_change_wrong_current',
  'admin_email_wrong_password',
  'admin_totp_start_wrong_password',
  'admin_totp_disable_wrong_password',
  'admin_totp_disable_wrong_code',
] as const

const CLOSED = 'Too many wrong passwords or codes on this account in the last hour. Sign in again later.'
const BUSY = 'Another check on this account is still running. Try again in a moment.'

async function wrongAnswers(ctx: AppContext, adminId: string): Promise<number> {
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(securityEvents)
    .where(
      and(
        gte(securityEvents.occurredAt, new Date(ctx.now() - HOUR_MS)),
        inArray(securityEvents.kind, [...WRONG_ANSWER_KINDS]),
        sql`${securityEvents.details}->>'adminId' = ${adminId}`,
      ),
    )
  return row?.n ?? 0
}

async function endSession(ctx: AppContext, adminId: string, sessionId: string, meta: RequestMeta): Promise<void> {
  await ctx.db
    .update(adminSessions)
    .set({ revokedAt: new Date(ctx.now()) })
    .where(and(eq(adminSessions.id, sessionId), eq(adminSessions.adminId, adminId), isNull(adminSessions.revokedAt)))
  await recordSecurityEvent(ctx.db, ctx.log, {
    severity: 'high',
    category: 'admin',
    kind: 'admin_secret_checks_locked',
    ipHash: meta.ipHash,
    route: meta.route,
    requestId: meta.requestId,
    details: { adminId, sessionId },
    actionTaken: 'blocked',
  })
}

/**
 * Runs `check` (which verifies a password or code and, on a wrong answer,
 * records one of WRONG_ANSWER_KINDS and throws) under the per-admin limit.
 * While the limit is reached nothing is checked: 429, and this session ends.
 */
export async function guardSecretCheck<T>(ctx: AppContext, who: { adminId: string; sessionId: string }, meta: RequestMeta, check: () => Promise<T>): Promise<T> {
  // A transaction only to hold the lock: `check` writes through its own connections, hence a try-lock (see above)
  return withTryLock(ctx.db, LOCK_KEYS.adminSecretChecksSpace, who.adminId, BUSY, async () => {
    if ((await wrongAnswers(ctx, who.adminId)) >= WRONG_SECRETS_PER_ADMIN_PER_HOUR) {
      await endSession(ctx, who.adminId, who.sessionId, meta)
      throw new HttpError('RATE_LIMITED', CLOSED)
    }
    try {
      return await check()
    } catch (error) {
      // The answer that reached the limit ends the session that gave it
      if ((await wrongAnswers(ctx, who.adminId)) >= WRONG_SECRETS_PER_ADMIN_PER_HOUR) await endSession(ctx, who.adminId, who.sessionId, meta)
      throw error
    }
  })
}
