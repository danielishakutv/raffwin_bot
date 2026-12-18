/**
 * Every transaction-scoped advisory lock key in one place. Keys already used
 * before the web platform are listed so a new one never collides with them;
 * new keys take the 7273xx and 7274xx ranges.
 *
 * Two forms exist and PostgreSQL keeps them apart: pg_advisory_xact_lock(key)
 * with one bigint, and pg_advisory_xact_lock(space, hashtext(name)) with two
 * ints, where `space` names a family of locks (one per feature key, username...).
 *
 * The pool rule (18 Dec 2026). A transaction that waits on a lock holds a
 * pooled connection the whole time it waits. So:
 *
 *   - when the holder needs a second pooled connection (ctx.db, a service
 *     given ctx, sendDirect, recordSecurityEvent with ctx.db), nobody may wait:
 *     with as many waiters as the pool has connections, the holder never gets
 *     its second one and the whole API stops. Use tryLockOrBusy (429 at once).
 *   - when anyone can send the request without signing in (sign-in, sign-up,
 *     codes), nobody may wait either: a flood on one phone number or username
 *     would otherwise park every connection on that one lock. tryLockOrBusy.
 *   - a waiting lock (pg_advisory_xact_lock) is kept only where the holder
 *     works through its own transaction alone and only signed-in admins (or
 *     the worker) can queue on it.
 */
import { sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import { HttpError } from './http-error'

export const LOCK_KEYS = {
  /* In use before the web platform (where they are defined) */
  audit: 727_001, // admin/audit.ts, one bigint: the audit chain head
  outboxSender: 727_101, // services/worker.ts, one bigint
  scheduler: 727_102, // services/worker.ts, one bigint
  draws: 727_103, // services/worker.ts, one bigint
  featuresSpace: 727_201, // admin/features-admin.ts, space + hashtext(feature key)
  adminWebLoginSpace: 727_210, // admin/web-login.ts, space + hashtext(ip or username)

  /* Web platform (spec 8) */
  /** Payment reconciliation pass: one process at a time (one bigint) */
  paymentReconcile: 727_301,
  /** Admin alerts delivery pass */
  alertsDeliver: 727_302,
  /** Outbound messages (SMS, email) sender pass */
  outboundSender: 727_303,
  /** Inbox fan-out of broadcasts to the in-app channel */
  inboxFanOut: 727_304,
  /** Sign-up, reset and contact codes: space + hashtext(destination), so two requests cannot both pass the per-destination cap */
  codeDestinationSpace: 727_305,
  /** Sign-in failures: space + hashtext(identifier), for the per-account lock (LOGIN_LOCK) */
  loginSpace: 727_306,
  /** Book transfers between two accounts (both entries together) */
  bookTransfer: 727_401,
  /** Role changes and the "one super admin must remain" check (one bigint) */
  adminRoles: 727_402,
  /** Password and authenticator checks behind an admin session (/me/*): space + hashtext(admin id) */
  adminSecretChecksSpace: 727_403,
  /** Test sends of a broadcast (paid SMS and email): space + hashtext(admin id), across the count and the send */
  adminTestSendsSpace: 727_404,
} as const

export type LockKey = (typeof LOCK_KEYS)[keyof typeof LOCK_KEYS]

/** Takes pg_try_advisory_xact_lock(space, hashtext(name)) for the rest of the transaction: false when another transaction holds it */
export async function tryLock(tx: Pick<Db, 'execute'>, space: number, name: string): Promise<boolean> {
  const result = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(${space}, hashtext(${name})) as locked`)
  return result.rows[0]?.locked === true
}

/**
 * tryLock, or 429 RATE_LIMITED with `busy` when another request holds the
 * lock. The transaction then ends at once and gives its connection back,
 * instead of parking it until the holder commits (the pool rule above).
 */
export async function tryLockOrBusy(tx: Pick<Db, 'execute'>, space: number, name: string, busy: string): Promise<void> {
  if (!(await tryLock(tx, space, name))) throw new HttpError('RATE_LIMITED', busy)
}

/**
 * Runs `work` while this request holds the lock, in a transaction kept open
 * only to hold it. `work` may use any other pooled connection: nobody ever
 * waits on a lock taken here, so no waiter can be holding the connection it
 * needs.
 */
export async function withTryLock<T>(db: Db, space: number, name: string, busy: string, work: () => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tryLockOrBusy(tx, space, name, busy)
    return work()
  })
}
