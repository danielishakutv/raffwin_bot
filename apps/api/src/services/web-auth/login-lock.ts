/**
 * The sign-in lock (spec 8.1.5). Failures are counted per identifier hash,
 * whether or not an account exists, from security_events rows written in the
 * attempt's own transaction under an advisory lock on that hash (as the admin
 * web sign-in does), so parallel guesses are counted one by one: a guess made
 * while another on the same identifier is being checked is refused (429).
 *
 *   5 failures from one IP hash within 15 minutes   that IP hash is locked out of that identifier for 15 minutes
 *   20 failures from anywhere within an hour         the identifier is locked for everyone for 15 minutes
 *
 * While locked no password is checked (one dummy argon2 still runs, so the
 * answer takes as long). A lock never ends live sessions. Setting a password
 * (reset, claim, first password, change) clears the lock: a 'login_lock_cleared'
 * event, after which earlier failures no longer count.
 *
 * The identifier is never stored: only idKey, a sha256 of its normalised form.
 */
import { and, eq, gte, sql } from 'drizzle-orm'
import { LOGIN_LOCK } from '@raffwin/shared'
import type { AppContext, RequestMeta } from '../../context'
import type { Db } from '../../db/client'
import { securityEvents, type UserRow } from '../../db/schema'
import { sha256Hex } from '../../lib/crypto'
import { LOCK_KEYS, tryLockOrBusy } from '../../lib/locks'

type Writer = Pick<Db, 'insert' | 'select' | 'execute'>

const FAILED = 'login_failed'
const LOCKED = 'login_locked'
const CLEARED = 'login_lock_cleared'

const MIN = 60_000
const IP_WINDOW = LOGIN_LOCK.perIpWindowMinutes * MIN
const ALL_WINDOW = LOGIN_LOCK.allWindowMinutes * MIN
const LOCK = LOGIN_LOCK.lockMinutes * MIN

/** The hash a phone or email is counted under (its normalised value: E.164 or lower-case) */
export function identifierKey(value: string): string {
  return sha256Hex(`login:${value}`).slice(0, 40)
}

/** Every identifier key of an account: wrong passwords on an authed form count toward each */
export function accountKeys(user: Pick<UserRow, 'phone' | 'email'>): string[] {
  return [user.phone, user.email].filter((v): v is string => Boolean(v)).map(identifierKey)
}

/** What a second attempt on an identifier hears while the first is still being checked */
export const LOGIN_BUSY = 'Another sign-in with these details is still being checked. Try again in a moment.'

/**
 * One attempt per identifier at a time, until commit; a second one meanwhile
 * is answered 429 at once (`busy`) instead of queueing. Anyone can send these
 * requests: a queue would let a flood on one phone number or email park every
 * pooled connection on this lock while each holder runs argon2 (lib/locks.ts).
 * The busy answer is the same whether or not the identifier has an account.
 */
export async function lockKey(tx: Pick<Db, 'execute'>, key: string, busy = LOGIN_BUSY): Promise<void> {
  await tryLockOrBusy(tx, LOCK_KEYS.loginSpace, key, busy)
}

/** When the newest run of `count` failures inside `windowMs` ends its lock (0 when there is none) */
function lockEnd(times: number[], count: number, windowMs: number): number {
  let end = 0
  for (let i = count - 1; i < times.length; i += 1) {
    const last = times[i] as number
    const first = times[i - count + 1] as number
    if (last - first <= windowMs) end = Math.max(end, last + LOCK)
  }
  return end
}

/**
 * Epoch ms until which this identifier is locked for this IP hash, or null.
 * Run under lockKey.
 */
export async function lockedUntil(tx: Pick<Db, 'select'>, key: string, ipHash: string | null, nowMs: number): Promise<number | null> {
  const horizon = new Date(nowMs - ALL_WINDOW - LOCK)
  const [clear] = await tx
    .select({ at: sql<Date | null>`max(${securityEvents.occurredAt})`.mapWith(securityEvents.occurredAt) })
    .from(securityEvents)
    .where(and(eq(securityEvents.kind, CLEARED), gte(securityEvents.occurredAt, horizon), sql`${securityEvents.details}->>'idKey' = ${key}`))
  const clearedAt = clear?.at ?? null
  const since = clearedAt && clearedAt > horizon ? clearedAt : horizon
  const rows = await tx
    .select({ at: securityEvents.occurredAt, ipHash: securityEvents.ipHash })
    .from(securityEvents)
    .where(and(eq(securityEvents.kind, FAILED), gte(securityEvents.occurredAt, since), sql`${securityEvents.details}->>'idKey' = ${key}`))
    .orderBy(securityEvents.occurredAt)
  // A clear at the same instant as a failure wins: the failure came before the password was set
  const after = rows.filter((r) => !clearedAt || r.at.getTime() > clearedAt.getTime())
  const all = after.map((r) => r.at.getTime())
  const mine = after.filter((r) => r.ipHash === ipHash).map((r) => r.at.getTime())
  const end = Math.max(lockEnd(mine, LOGIN_LOCK.perIpFailures, IP_WINDOW), lockEnd(all, LOGIN_LOCK.allFailures, ALL_WINDOW))
  return end > nowMs ? end : null
}

/**
 * A lock event in the caller's transaction. Unlike recordSecurityEvent a
 * failed insert fails the attempt: these rows are what the lock counts, so an
 * unrecorded failure would be a free guess.
 */
async function lockEvent(
  ctx: AppContext,
  tx: Pick<Db, 'insert'>,
  kind: string,
  meta: RequestMeta,
  nowMs: number,
  details: Record<string, unknown>,
  extra: { userId?: string | null; severity?: 'low' | 'medium' | 'high'; actionTaken?: 'none' | 'blocked' } = {},
): Promise<void> {
  const row: typeof securityEvents.$inferInsert = {
    occurredAt: new Date(nowMs),
    severity: extra.severity ?? 'low',
    category: 'auth',
    kind,
    fingerprint: `${meta.ipHash ?? 'noip'}:auth:${meta.route}`,
    ipHash: meta.ipHash,
    userId: extra.userId ?? null,
    route: meta.route,
    requestId: meta.requestId,
    details,
    actionTaken: extra.actionTaken ?? 'none',
  }
  ctx.log.warn({ securityEvent: { ...row, details: { idKey: details.idKey } } }, `security event: ${kind}`)
  await tx.insert(securityEvents).values(row)
}

export function recordFailure(ctx: AppContext, tx: Writer, key: string, meta: RequestMeta, nowMs: number, userId: string | null = null): Promise<void> {
  return lockEvent(ctx, tx, FAILED, meta, nowMs, { idKey: key }, { userId })
}

export function recordLocked(ctx: AppContext, tx: Writer, key: string, meta: RequestMeta, nowMs: number, until: number): Promise<void> {
  return lockEvent(ctx, tx, LOCKED, meta, nowMs, { idKey: key, until: new Date(until).toISOString() }, { severity: 'medium', actionTaken: 'blocked' })
}

/** A password was set: earlier failures on every identifier of the account stop counting */
export async function clearLock(ctx: AppContext, tx: Writer, user: Pick<UserRow, 'id' | 'phone' | 'email'>, keys: string[], meta: RequestMeta, nowMs: number): Promise<void> {
  for (const key of new Set([...accountKeys(user), ...keys])) {
    await lockEvent(ctx, tx, CLEARED, meta, nowMs, { idKey: key }, { userId: user.id })
  }
}

/** Whole minutes left on a lock, at least 1 */
export function minutesLeft(until: number, nowMs: number): number {
  return Math.max(1, Math.ceil((until - nowMs) / MIN))
}
