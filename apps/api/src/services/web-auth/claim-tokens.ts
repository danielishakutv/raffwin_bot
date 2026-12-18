/**
 * One-time account links for people who joined on Telegram (spec 1.5 and
 * 8.1.13): https://<app>/claim#t=<token>. The token is 32 random bytes; only
 * its sha256 is stored (account_claim_tokens). 14 days, one use, void once
 * the account has a password. It is marked used in the transaction that sets
 * the password, never when the link is only looked at.
 *
 * mintClaimToken is the one way to make a link: the bot's sender (when it
 * dispatches a claim-link message), broadcasts and the admin claim-link route
 * all call it, and it refuses an account that already has a password.
 */
import { and, eq, gt, isNull } from 'drizzle-orm'
import { CLAIM_LINK_DAYS } from '@raffwin/shared'
import type { AppContext } from '../../context'
import type { Db } from '../../db/client'
import { accountClaimTokens, users, CLAIM_TOKEN_SOURCES } from '../../db/schema'
import { newLinkToken, sha256Hex } from '../../lib/crypto'

type ClaimTokenRow = typeof accountClaimTokens.$inferSelect
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

export function claimTokenHash(token: string): string {
  return sha256Hex(token)
}

/** A token row that still works (not used, not voided, not expired), found by id or by the token's hash */
export async function liveClaimToken(
  db: Pick<Db, 'select'> | Tx,
  by: { id: string } | { hash: string },
  nowMs: number,
  forUpdate = false,
): Promise<ClaimTokenRow | null> {
  const query = db
    .select()
    .from(accountClaimTokens)
    .where(
      and(
        'id' in by ? eq(accountClaimTokens.id, by.id) : eq(accountClaimTokens.tokenHash, by.hash),
        isNull(accountClaimTokens.usedAt),
        isNull(accountClaimTokens.voidedAt),
        gt(accountClaimTokens.expiresAt, new Date(nowMs)),
      ),
    )
  const [row] = forUpdate ? await query.for('update') : await query
  return row ?? null
}

/**
 * A new link token for a Telegram-era account with no password, or null when
 * the account has a password (or does not exist). The token is returned once
 * and never stored. `voidEarlier` voids the user's other live tokens from the
 * same notification (a retried send).
 */
export async function mintClaimToken(
  db: Pick<Db, 'select' | 'insert' | 'update'>,
  input: { userId: string; source: (typeof CLAIM_TOKEN_SOURCES)[number]; nowMs: number; notificationId?: string | null; adminId?: string | null },
): Promise<string | null> {
  const [user] = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, input.userId))
  if (!user || user.passwordHash !== null) return null
  if (input.notificationId) {
    await db
      .update(accountClaimTokens)
      .set({ voidedAt: new Date(input.nowMs) })
      .where(and(eq(accountClaimTokens.notificationId, input.notificationId), isNull(accountClaimTokens.usedAt), isNull(accountClaimTokens.voidedAt)))
  }
  const token = newLinkToken()
  await db.insert(accountClaimTokens).values({
    userId: input.userId,
    tokenHash: claimTokenHash(token),
    source: input.source,
    notificationId: input.notificationId ?? null,
    createdByAdminId: input.adminId ?? null,
    expiresAt: new Date(input.nowMs + CLAIM_LINK_DAYS * 86_400_000),
    createdAt: new Date(input.nowMs),
  })
  return token
}

/** The link a person opens: the token in the fragment, which browsers never send to a server (spec 8.1.13) */
export function claimLink(ctx: Pick<AppContext, 'config'>, token: string): string | null {
  if (!ctx.config.PUBLIC_APP_URL) return null
  return new URL(`/claim#t=${token}`, ctx.config.PUBLIC_APP_URL).toString()
}
