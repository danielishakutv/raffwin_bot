/**
 * Account helpers shared by the web sign-in flows: finding an account by its
 * phone or email, the reserved Paystack email domain, setting a password
 * (spec 8.1.10) and ending sessions.
 */
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { AUTH_MESSAGES, validatePassword, type Identifier } from '@raffwin/shared'
import type { AppContext, RequestMeta } from '../../context'
import type { Db } from '../../db/client'
import { accountClaimTokens, authChallenges, sessions, users, type UserRow } from '../../db/schema'
import { HttpError } from '../../lib/http-error'
import { clearLock } from './login-lock'

type Reader = Pick<Db, 'select'>
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

/** The account holding this verified phone or email, or null */
export async function findAccount(db: Reader, id: Identifier): Promise<UserRow | null> {
  const [row] = await db
    .select()
    .from(users)
    .where(id.kind === 'phone' ? eq(users.phone, id.value) : sql`lower(${users.email}) = ${id.value}`)
  return row ?? null
}

/**
 * A code sent to the account's own contact (a reset, a same-phone claim) is
 * proof only while that contact is still the account's: once the owner has
 * moved to a new phone or email, whoever holds the old SIM or mailbox must not
 * be able to finish what they started there (AUTH-2).
 */
export function stillAccountContact(row: { channel: 'sms' | 'email'; destination: string }, user: Pick<UserRow, 'phone' | 'email'>): boolean {
  if (row.channel === 'sms') return user.phone === row.destination
  return user.email !== null && user.email.toLowerCase() === row.destination.toLowerCase()
}

/**
 * Ends this account's open reset and claim challenges sent to `oldDestination`,
 * in the transaction that replaces that contact. stillAccountContact refuses
 * them anyway; this makes them dead at once, and drops any payload they carry.
 */
export async function voidCodesToOldContact(tx: Pick<Db, 'update'>, userId: string, oldDestination: string | null, nowMs: number): Promise<void> {
  if (!oldDestination) return
  await tx
    .update(authChallenges)
    .set({ usedAt: new Date(nowMs), payload: null })
    .where(
      and(
        eq(authChallenges.userId, userId),
        inArray(authChallenges.purpose, ['reset', 'claim']),
        sql`lower(${authChallenges.destination}) = ${oldDestination.toLowerCase()}`,
        isNull(authChallenges.usedAt),
      ),
    )
}

/** Locks and reads a user row inside a transaction */
export async function lockUser(tx: Tx, userId: string): Promise<UserRow | null> {
  const [row] = await tx.select().from(users).where(eq(users.id, userId)).for('update')
  return row ?? null
}

/**
 * The domain Paystack placeholder emails used (pay.<host of PUBLIC_APP_URL>,
 * spec 8.2.9), or null while the app has no public address. No new order
 * gets one since 18 Dec 2026 (Paystack is given the player's confirmed email
 * only), but orders made before then stored them, so the domain stays
 * reserved and can never become a player's address.
 */
export function reservedEmailDomain(ctx: Pick<AppContext, 'config'>): string | null {
  if (!ctx.config.PUBLIC_APP_URL) return null
  return `pay.${new URL(ctx.config.PUBLIC_APP_URL).hostname.toLowerCase()}`
}

/** Sign-up, contact change and claim refuse an address on the placeholder domain (spec 8.1.15) */
export function refuseReservedEmail(ctx: Pick<AppContext, 'config'>, id: Identifier, field = 'identifier'): void {
  if (id.kind !== 'email') return
  const reserved = reservedEmailDomain(ctx)
  if (!reserved) return
  const domain = id.value.slice(id.value.lastIndexOf('@') + 1)
  if (domain === reserved || domain.endsWith(`.${reserved}`)) {
    throw new HttpError('INVALID_INPUT', AUTH_MESSAGES.reservedEmail, { [field]: AUTH_MESSAGES.reservedEmail })
  }
}

/** The first name a message greets someone by */
export function greetingName(user: Pick<UserRow, 'fullName' | 'tgFirstName'>): string | null {
  return user.tgFirstName?.trim() || user.fullName?.trim().split(/\s+/)[0] || null
}

/**
 * Sets the password inside the caller's transaction (spec 8.1.10): a legacy
 * Telegram account gets claimed_at, every unused account link of the user is
 * marked used, and the sign-in lock is cleared. Ending sessions is separate
 * (revokeSessions), because a password change keeps the caller's own.
 */
export async function setPassword(
  ctx: AppContext,
  tx: Tx,
  user: UserRow,
  passwordHash: string,
  meta: RequestMeta,
  extra: Partial<typeof users.$inferInsert> = {},
): Promise<UserRow> {
  const now = new Date(ctx.now())
  const legacy = user.telegramId !== null && user.passwordHash === null
  const [row] = await tx
    .update(users)
    .set({
      ...extra,
      passwordHash,
      passwordSetAt: now,
      ...(legacy && !user.claimedAt ? { claimedAt: now } : {}),
      updatedAt: sql`now()`,
    })
    .where(eq(users.id, user.id))
    .returning()
  if (!row) throw new Error(`user ${user.id} vanished while setting a password`)
  await tx
    .update(accountClaimTokens)
    .set({ usedAt: now })
    .where(and(eq(accountClaimTokens.userId, user.id), isNull(accountClaimTokens.usedAt), isNull(accountClaimTokens.voidedAt)))
  await clearLock(ctx, tx, row, [], meta, now.getTime())
  return row
}

/**
 * Ends every live session of the player, except the family of `keepSessionId`
 * when given (a password change keeps the device that made it).
 */
export async function revokeSessions(tx: Pick<Db, 'update' | 'select'>, userId: string, reason: string, nowMs: number, keepSessionId?: string): Promise<void> {
  let keepFamily: string | null = null
  if (keepSessionId) {
    const [own] = await tx.select({ familyId: sessions.familyId }).from(sessions).where(eq(sessions.id, keepSessionId))
    keepFamily = own?.familyId ?? null
  }
  await tx
    .update(sessions)
    .set({ revokedAt: new Date(nowMs), revokedReason: reason })
    .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt), keepFamily ? ne(sessions.familyId, keepFamily) : undefined))
}

/** The refusal for a suspended or banned account, after its code or password proved who it is */
export function suspended(): HttpError {
  return new HttpError('ACCOUNT_SUSPENDED', AUTH_MESSAGES.accountSuspended)
}

/** The password rule that needs the sign-in names: not the account's own phone or email (spec 1.4) */
export function refusePasswordLikeContact(password: string, contacts: (string | null | undefined)[], field = 'password'): void {
  for (const contact of contacts) {
    if (!contact) continue
    const problem = validatePassword(password, contact)
    if (problem) throw new HttpError('INVALID_INPUT', problem, { [field]: problem })
  }
}
