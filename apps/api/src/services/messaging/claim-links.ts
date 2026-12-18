/**
 * One-time account links for people who joined on Telegram (spec 1.5 and
 * 8.1.13, 8.3.1): https://<app>/claim#t=<token>, 14 days, one use. Only the
 * sha256 of the token is stored (account_claim_tokens); the token itself
 * exists only in the message that carries it.
 *
 * Minted at the moment a message goes out, never earlier: the bot's move
 * notice mints one per reply, and a broadcast with claimLink keeps the
 * placeholder {claim_link} in notifications.text until the Telegram sender
 * dispatches it (a retry mints a new token and voids the one before).
 * Never for an account that already has a password.
 */
import { and, eq, gt, isNull, sql } from 'drizzle-orm'
import { CLAIM_LINK_DAYS } from '@raffwin/shared'
import type { AppContext } from '../../context'
import type { Db } from '../../db/client'
import { accountClaimTokens, users } from '../../db/schema'
import { newLinkToken, sha256Hex } from '../../lib/crypto'

type Writer = Pick<Db, 'insert' | 'update' | 'select'>

export interface MintedLink {
  url: string
  tokenId: string
}

/** The address a claim token opens: the fragment never reaches a server (spec 8.1.13) */
export function claimLinkUrl(appUrl: string, token: string): string {
  return `${new URL('/claim', appUrl).toString()}#t=${token}`
}

/**
 * Mints a link for a legacy account, or returns null when there is none to
 * mint: no PUBLIC_APP_URL, no such account, or it already has a password.
 *
 *   source 'bot'        voids the user's earlier live bot links (the newest reply wins)
 *   source 'broadcast'  voids the earlier link minted for the same notification (a retry)
 */
export async function mintClaimLink(
  ctx: Pick<AppContext, 'config' | 'now'>,
  db: Writer,
  input: { userId: string; source: 'bot' | 'broadcast'; notificationId?: string | null; appUrl?: string | null },
): Promise<MintedLink | null> {
  const appUrl = input.appUrl ?? ctx.config.PUBLIC_APP_URL
  if (!appUrl) return null
  const [u] = await db.select({ id: users.id, passwordHash: users.passwordHash }).from(users).where(eq(users.id, input.userId))
  if (!u || u.passwordHash !== null) return null
  const now = new Date(ctx.now())
  const live = and(eq(accountClaimTokens.userId, u.id), isNull(accountClaimTokens.usedAt), isNull(accountClaimTokens.voidedAt), gt(accountClaimTokens.expiresAt, now))
  if (input.source === 'broadcast' && input.notificationId) {
    await db
      .update(accountClaimTokens)
      .set({ voidedAt: now })
      .where(and(live, eq(accountClaimTokens.notificationId, input.notificationId)))
  } else if (input.source === 'bot') {
    await db
      .update(accountClaimTokens)
      .set({ voidedAt: now })
      .where(and(live, eq(accountClaimTokens.source, 'bot')))
  }
  const token = newLinkToken()
  const [row] = await db
    .insert(accountClaimTokens)
    .values({
      userId: u.id,
      tokenHash: sha256Hex(token),
      source: input.source,
      notificationId: input.notificationId ?? null,
      expiresAt: new Date(now.getTime() + CLAIM_LINK_DAYS * 86_400_000),
    })
    .returning({ id: accountClaimTokens.id })
  if (!row) throw new Error('claim token insert returned no row')
  return { url: claimLinkUrl(appUrl, token), tokenId: row.id }
}

/** Live (unused, not voided, not expired) claim links of a user, for tests and the admin */
export async function liveClaimLinks(db: Pick<Db, 'select'>, userId: string, nowMs: number): Promise<number> {
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(accountClaimTokens)
    .where(and(eq(accountClaimTokens.userId, userId), isNull(accountClaimTokens.usedAt), isNull(accountClaimTokens.voidedAt), gt(accountClaimTokens.expiresAt, new Date(nowMs))))
  return r?.n ?? 0
}
