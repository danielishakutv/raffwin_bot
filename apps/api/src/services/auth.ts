/**
 * Player sessions (docs/ARCHITECTURE.md section 5, spec 1.2, 1.5 and 8.1).
 *
 * A session is a 15-minute access token plus a 30-day rotating refresh token
 * (only its sha256 is stored). Web sign-in lives in services/web-auth/; this
 * file holds the session itself and the Telegram path:
 *
 *   loginWithInitData   initData -> verified -> the account by telegram_id.
 *                       TELEGRAM_LOGIN decides what it may do (spec 1.5, 8.1.12):
 *                         legacy (default)  only accounts that exist and have
 *                                           no password yet; creates nothing
 *                         full              the old behaviour: the first open
 *                                           creates the account (tests)
 *                         off               refused
 *   refreshSession      rotation with the lost-response and 30-second grace
 *                       rules of spec 8.1.3
 *   logout             ends a session's family
 */
import { and, eq, isNull, sql } from 'drizzle-orm'
import { AUTH_MESSAGES, parseStartParam, USERNAME_RE } from '@raffwin/shared'
import type { AppContext, RequestMeta } from '../context'
import { uniqueViolation } from '../db/client'
import { initDataUses, referralHints, sessions, users, type UserRow } from '../db/schema'
import { newReferralCode, newRefreshToken, sha256Hex } from '../lib/crypto'
import { HttpError } from '../lib/http-error'
import { recordSecurityEvent } from '../lib/security-events'
import { readInitDataUser, verifyTelegramData, type InitDataUser } from '../lib/telegram-auth'
import { noteUse } from './analytics'
import { activityFields } from './engagement'
import { tellReferrerJoined } from './referral-notices'
import { giveDefaultTags } from './tags'
import { deviceLabel } from './web-auth/device'

export interface SessionTokens {
  accessToken: string
  accessTokenExpiresAt: number
  refreshToken: string
  refreshTokenExpiresAt: number
}

const REOPEN = 'Sign in again.'
const SUSPENDED = AUTH_MESSAGES.accountSuspended

/** POST /v1/auth/telegram: a session, and whether the account still has to choose a password */
export interface TelegramLogin {
  tokens: SessionTokens
  needsPassword: boolean
}

export async function loginWithInitData(ctx: AppContext, initData: string, meta: RequestMeta): Promise<TelegramLogin> {
  const mode = ctx.config.TELEGRAM_LOGIN
  if (mode === 'off') {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: 'low',
      category: 'auth',
      kind: 'telegram_login_off',
      ipHash: meta.ipHash,
      route: meta.route,
      requestId: meta.requestId,
    })
    throw new HttpError('AUTH_INVALID', AUTH_MESSAGES.telegramHasPassword)
  }
  const now = ctx.now()
  const verified = verifyTelegramData(initData, ctx.config.BOT_TOKEN, {
    maxAgeSeconds: signInMaxAgeSeconds(ctx),
    now,
  })
  if (!verified.ok) {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: verified.reason === 'bad_hash' ? 'high' : 'medium',
      category: 'initdata',
      kind: `initdata_${verified.reason}`,
      ipHash: meta.ipHash,
      route: meta.route,
      requestId: meta.requestId,
    })
    if (verified.reason === 'expired') {
      throw new HttpError('AUTH_EXPIRED', `This Raffle Win session is too old. ${REOPEN}`)
    }
    throw new HttpError('AUTH_INVALID', `Telegram could not confirm this session. ${REOPEN}`)
  }

  const tgUser = readInitDataUser(verified.fields)
  if (!tgUser) {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: 'medium',
      category: 'initdata',
      kind: 'initdata_no_user',
      ipHash: meta.ipHash,
      route: meta.route,
      requestId: meta.requestId,
    })
    throw new HttpError('AUTH_INVALID', `Telegram did not send your account details. ${REOPEN}`)
  }

  await checkReplay(ctx, initData, tgUser.id, verified.authDate, meta)

  const start = parseStartParam(verified.fields.get('start_param'))
  // When they were last here, before this open moves it (analytics: a new visit or the same one)
  const [before] = await ctx.db
    .select({ lastSeenAt: users.lastSeenAt, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.telegramId, tgUser.id))
  if (mode === 'legacy') {
    // Only the people who joined on Telegram and have not set a password yet (spec 1.5, 8.1.12)
    const refusal = !before ? 'telegram_unknown_user' : before.passwordHash !== null ? 'telegram_has_password' : null
    if (refusal) {
      await recordSecurityEvent(ctx.db, ctx.log, {
        severity: 'low',
        category: 'auth',
        kind: refusal,
        ipHash: meta.ipHash,
        route: meta.route,
        requestId: meta.requestId,
      })
      throw new HttpError('AUTH_INVALID', refusal === 'telegram_unknown_user' ? AUTH_MESSAGES.telegramUnknown : AUTH_MESSAGES.telegramHasPassword)
    }
  }
  const user = await upsertTelegramUser(ctx, tgUser, start?.kind === 'referral' ? start.code : null, meta)

  if (user.status !== 'active') {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: 'medium',
      category: 'auth',
      kind: 'login_while_suspended',
      ipHash: meta.ipHash,
      route: meta.route,
      userId: user.id,
      requestId: meta.requestId,
      details: { status: user.status },
      actionTaken: 'blocked',
    })
    throw new HttpError('ACCOUNT_SUSPENDED', SUSPENDED)
  }

  await noteUse(ctx, user.id, before?.lastSeenAt ?? null)
  const tokens = await createSession(ctx, user.id, crypto.randomUUID(), meta)
  return { tokens, needsPassword: user.passwordHash === null }
}

/**
 * The oldest initData /auth/telegram accepts. The app posts it the moment the
 * page opens inside Telegram, so anything older is a copy (a shared or synced
 * address, a screenshot): never more than 5 minutes, even if
 * INITDATA_MAX_AGE_SECONDS (also used by the old admin paths) is longer.
 */
export const TELEGRAM_SIGNIN_MAX_AGE_SECONDS = 300

function signInMaxAgeSeconds(ctx: AppContext): number {
  return Math.min(ctx.config.INITDATA_MAX_AGE_SECONDS, TELEGRAM_SIGNIN_MAX_AGE_SECONDS)
}

/**
 * Records each initData string and refuses a second use. The web client
 * removes #tgWebAppData from the address before the first render, so a
 * reload never sends the same string again; a second use is a copy. In
 * legacy mode (the only one production allows) it is always single use: one
 * copied string must not open a session on a second device (AUTH-4).
 * INITDATA_SINGLE_USE=false is honoured only by the old full mode in tests.
 */
async function checkReplay(ctx: AppContext, initData: string, telegramId: number, authDate: number, meta: RequestMeta) {
  const expiresAt = new Date((authDate + signInMaxAgeSeconds(ctx)) * 1000)
  const [row] = await ctx.db
    .insert(initDataUses)
    .values({ hash: sha256Hex(initData), telegramId, expiresAt })
    .onConflictDoUpdate({
      target: initDataUses.hash,
      set: { useCount: sql`${initDataUses.useCount} + 1`, lastUsedAt: sql`now()` },
    })
    .returning({ useCount: initDataUses.useCount })

  if (row && row.useCount > 1) {
    const single = ctx.config.INITDATA_SINGLE_USE || ctx.config.TELEGRAM_LOGIN === 'legacy'
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: single ? 'medium' : 'low',
      category: 'initdata',
      kind: 'initdata_reuse',
      ipHash: meta.ipHash,
      route: meta.route,
      requestId: meta.requestId,
      details: { useCount: row.useCount, telegramId },
      actionTaken: single ? 'blocked' : 'none',
    })
    if (single) throw new HttpError('AUTH_INVALID', `This session was already used. ${REOPEN}`)
  }
}

/** Telegram's username when it fits ours (3-20 of a-z 0-9 _), else null. */
function usernameFromTelegram(tg: InitDataUser): string | null {
  const u = tg.username?.toLowerCase() ?? ''
  return USERNAME_RE.test(u) ? u : null
}

export function generatedUsername(): string {
  return `player_${newReferralCode().toLowerCase().slice(0, 6)}`
}

function displayName(tg: InitDataUser): string {
  return [tg.first_name, tg.last_name].filter(Boolean).join(' ').trim().slice(0, 120) || 'Raffle Win player'
}

/**
 * Finds or creates the player. There is no sign-up form: opening the bot is
 * the account (decision of 16 Oct). A new account gets its Telegram username
 * (or player_xxxxxx if that is missing, invalid or taken), its Telegram name,
 * and the referrer from the link it was first opened with. The referral bond
 * is set once, at creation, and never changes.
 */
async function upsertTelegramUser(
  ctx: AppContext,
  tg: InitDataUser,
  referralCode: string | null,
  meta: RequestMeta,
): Promise<UserRow> {
  const now = new Date(ctx.now())
  const telegramFields = {
    tgUsername: tg.username ?? null,
    tgFirstName: tg.first_name ?? null,
    tgLastName: tg.last_name ?? null,
    tgLanguageCode: tg.language_code ?? null,
    tgIsPremium: tg.is_premium === true,
    // An app open: seen now, and the bot's reminder schedule starts again (services/engagement.ts)
    ...(await activityFields(ctx)),
    // Telegram says the bot may message this player: a 403 from before they allowed it no longer applies
    // (if they still block it, the next message's 403 marks them again)
    ...(tg.allows_write_to_pm === true ? { botBlockedAt: null } : {}),
  }

  const [existing] = await ctx.db.select().from(users).where(eq(users.telegramId, tg.id))
  if (existing) return refreshExisting(ctx, existing, tg, telegramFields)

  // The code on the opening link wins; otherwise one the bot saw in /start ref_<code> before this first open
  const code0 = referralCode ?? (await referralHint(ctx, tg.id))
  const referrerId = code0 ? await referrerFor(ctx, code0, meta) : null
  let username = usernameFromTelegram(tg) ?? generatedUsername()
  let code = newReferralCode()
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      const [row] = await ctx.db
        .insert(users)
        .values({
          telegramId: tg.id,
          ...telegramFields,
          username,
          fullName: displayName(tg),
          referralCode: code,
          referredByUserId: referrerId,
          referredAt: referrerId ? now : null,
          signedUpAt: now,
        })
        .returning()
      if (row) {
        // A missing default tag only matters for raffles limited to it; the sign-up stands either way
        await giveDefaultTags(ctx.db, row.id).catch((error: unknown) => ctx.log.error({ err: error, userId: row.id }, 'could not give the default tags; the sign-up stands'))
        if (referrerId) {
          await tellReferrerJoined(ctx, ctx.db, referrerId, row).catch((error: unknown) =>
            ctx.log.error({ err: error, userId: row.id, referrerId }, 'could not queue the referrer message; the sign-up stands'),
          )
        }
        return row
      }
    } catch (error) {
      const constraint = uniqueViolation(error)
      if (constraint === 'users_username_key') username = generatedUsername()
      else if (constraint === 'users_referral_code_key') code = newReferralCode()
      else if (constraint === 'users_telegram_id_key') {
        // Two first opens raced; the other one created the row
        const [row] = await ctx.db.select().from(users).where(eq(users.telegramId, tg.id))
        if (row) return row
      } else throw error
    }
  }
  throw new Error(`could not create an account for telegram ${tg.id} after 8 attempts`)
}

/** Keeps Telegram details current; fills the profile of accounts made before sign-up was removed. */
async function refreshExisting(
  ctx: AppContext,
  user: UserRow,
  tg: InitDataUser,
  telegramFields: Partial<typeof users.$inferInsert>,
): Promise<UserRow> {
  const backfill = user.signedUpAt
    ? {}
    : { signedUpAt: new Date(ctx.now()), fullName: user.fullName ?? displayName(tg), username: user.username ?? usernameFromTelegram(tg) ?? generatedUsername() }
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const [row] = await ctx.db
        .update(users)
        .set({ ...telegramFields, ...backfill, updatedAt: sql`now()` })
        .where(eq(users.id, user.id))
        .returning()
      if (row) return row
    } catch (error) {
      if (uniqueViolation(error) === 'users_username_key' && 'username' in backfill) {
        backfill.username = generatedUsername()
        continue
      }
      throw error
    }
  }
  throw new Error(`could not update account ${user.id}`)
}

async function referralHint(ctx: AppContext, telegramId: number): Promise<string | null> {
  const [hint] = await ctx.db.select({ code: referralHints.code }).from(referralHints).where(eq(referralHints.telegramId, telegramId))
  return hint?.code ?? null
}

/** A referral code counts only if it belongs to an active account; otherwise it is recorded and ignored. */
export async function referrerFor(ctx: AppContext, code: string, meta: RequestMeta): Promise<string | null> {
  const [referrer] = await ctx.db
    .select({ id: users.id, status: users.status })
    .from(users)
    .where(eq(users.referralCode, code))
  if (referrer && referrer.status === 'active') return referrer.id
  await recordSecurityEvent(ctx.db, ctx.log, {
    severity: 'low',
    category: 'fraud',
    kind: referrer ? 'referral_inactive_referrer' : 'referral_unknown_code',
    ipHash: meta.ipHash,
    route: meta.route,
    requestId: meta.requestId,
    details: { code },
  })
  return null
}

/** A new refresh-token session (and access token) for a signed-in player; exported for the web sign-in routes and test fixtures */
export async function createSession(ctx: AppContext, userId: string, familyId: string, meta: RequestMeta): Promise<SessionTokens> {
  const now = ctx.now()
  const refreshToken = newRefreshToken()
  const refreshTokenExpiresAt = now + ctx.config.REFRESH_TOKEN_TTL_DAYS * 86_400_000
  const [session] = await ctx.db
    .insert(sessions)
    .values({
      userId,
      familyId,
      refreshTokenHash: sha256Hex(refreshToken),
      ipHash: meta.ipHash,
      userAgent: meta.userAgent?.slice(0, 400) ?? null,
      deviceLabel: deviceLabel(meta.userAgent),
      expiresAt: new Date(refreshTokenExpiresAt),
      createdAt: new Date(now),
    })
    .returning({ id: sessions.id })
  if (!session) throw new Error('session insert returned no row')
  const access = await ctx.tokens.issue({ userId, sessionId: session.id }, now)
  return { accessToken: access.token, accessTokenExpiresAt: access.expiresAt, refreshToken, refreshTokenExpiresAt }
}

/** What a refresh answers: a new access token, and a new refresh token for the cookie unless this was the grace case */
export interface RefreshResult {
  accessToken: string
  accessTokenExpiresAt: number
  /** Null in the 30-second grace: the cookie the browser holds is already the newest one */
  refresh: { token: string; expiresAt: number } | null
}

/** Rotated less than this long ago, a token presented again is a second tab, not a thief (spec 1.2) */
export const ROTATION_GRACE_MS = 30_000
/**
 * How long after a rotation the old token may still be re-rotated because its
 * answer was lost (spec 8.1.3). Without a limit, a copied old token replayed
 * days later, while the real device was simply closed, would get a fresh
 * session instead of tripping reuse detection (carry-forward 12). A client
 * that lost an answer retries within seconds; two minutes covers a slow
 * mobile network. Counted from the first rotation, so repeats do not extend it.
 */
export const LOST_RESPONSE_WINDOW_MS = 120_000
/** How far down a chain of rotations the grace looks for the live session */
const MAX_CHAIN = 10

type SessionRow = typeof sessions.$inferSelect
type Tx = Parameters<Parameters<AppContext['db']['transaction']>[0]>[0]

async function insertRotated(ctx: AppContext, tx: Tx, from: SessionRow, meta: RequestMeta) {
  const next = newRefreshToken()
  const now = ctx.now()
  const nextExpiresAt = now + ctx.config.REFRESH_TOKEN_TTL_DAYS * 86_400_000
  const [created] = await tx
    .insert(sessions)
    .values({
      userId: from.userId,
      familyId: from.familyId,
      refreshTokenHash: sha256Hex(next),
      ipHash: meta.ipHash,
      userAgent: meta.userAgent?.slice(0, 400) ?? null,
      deviceLabel: deviceLabel(meta.userAgent) ?? from.deviceLabel,
      expiresAt: new Date(nextExpiresAt),
      createdAt: new Date(now),
    })
    .returning({ id: sessions.id })
  if (!created) throw new Error('session insert returned no row')
  return { sessionId: created.id, refreshToken: next, refreshTokenExpiresAt: nextExpiresAt }
}

/** The live end of a chain of rotations starting at `id`, or null when the chain ends in a revoked or expired session */
async function liveHead(ctx: AppContext, tx: Tx, id: string): Promise<SessionRow | null> {
  let current = id
  for (let i = 0; i < MAX_CHAIN; i += 1) {
    const [row] = await tx.select().from(sessions).where(eq(sessions.id, current))
    if (!row) return null
    if (!row.replacedBySessionId) return row.revokedAt === null && row.expiresAt.getTime() > ctx.now() ? row : null
    current = row.replacedBySessionId
  }
  return null
}

/**
 * Exchanges the refresh token from the cookie for a new access token (spec 8.1.3):
 *
 *   live token              rotated: a new session in the same family, new cookie
 *   rotated under 2 min
 *   ago, successor never
 *   used                    the answer was lost on the way: the unused successor is
 *                           revoked and the token rotated again (new cookie)
 *   rotated under 30 s ago,
 *   successor used          another tab refreshed first: an access token for the
 *                           live session, no cookie
 *   rotated longer ago      a copy of the token exists: the whole family is revoked
 *                           (refresh_reused)
 */
export async function refreshSession(ctx: AppContext, refreshToken: string, meta: RequestMeta): Promise<RefreshResult> {
  const hash = sha256Hex(refreshToken)
  const outcome = await ctx.db.transaction(async (tx) => {
    const [session] = await tx.select().from(sessions).where(eq(sessions.refreshTokenHash, hash)).for('update')
    if (!session) return { kind: 'unknown' as const }
    const nowMs = ctx.now()

    if (session.replacedBySessionId) {
      const [successor] = await tx.select().from(sessions).where(eq(sessions.id, session.replacedBySessionId)).for('update')
      const [owner] = await tx.select({ status: users.status }).from(users).where(eq(users.id, session.userId))
      // revokedAt is when the token was first rotated; a lost-response re-rotation leaves it as it was
      const rotatedAt = session.revokedAt?.getTime() ?? 0
      const lostResponse =
        successor &&
        successor.revokedAt === null &&
        successor.lastUsedAt === null &&
        successor.expiresAt.getTime() > nowMs &&
        session.expiresAt.getTime() > nowMs &&
        nowMs - rotatedAt < LOST_RESPONSE_WINDOW_MS
      if (lostResponse) {
        if (!owner || owner.status !== 'active') return { kind: 'suspended' as const, session }
        // Lost response: the client never got the successor's tokens
        await tx.update(sessions).set({ revokedAt: new Date(nowMs), revokedReason: 'lost_response' }).where(eq(sessions.id, successor.id))
        const rotated = await insertRotated(ctx, tx, session, meta)
        await tx.update(sessions).set({ replacedBySessionId: rotated.sessionId }).where(eq(sessions.id, session.id))
        return { kind: 'rotated' as const, userId: session.userId, ...rotated }
      }
      if (nowMs - rotatedAt < ROTATION_GRACE_MS) {
        const head = await liveHead(ctx, tx, session.replacedBySessionId)
        if (head) {
          if (!owner || owner.status !== 'active') return { kind: 'suspended' as const, session }
          return { kind: 'grace' as const, userId: head.userId, sessionId: head.id }
        }
      }
      await tx
        .update(sessions)
        .set({ revokedAt: new Date(nowMs), revokedReason: 'reuse_detected' })
        .where(and(eq(sessions.familyId, session.familyId), isNull(sessions.revokedAt)))
      return { kind: 'reused' as const, session }
    }
    if (session.revokedAt) return { kind: 'revoked' as const, session }
    if (session.expiresAt.getTime() <= nowMs) return { kind: 'expired' as const, session }

    const [user] = await tx.select({ status: users.status }).from(users).where(eq(users.id, session.userId))
    if (!user || user.status !== 'active') return { kind: 'suspended' as const, session }

    const rotated = await insertRotated(ctx, tx, session, meta)
    await tx
      .update(sessions)
      .set({ replacedBySessionId: rotated.sessionId, revokedAt: new Date(nowMs), revokedReason: 'rotated', lastUsedAt: new Date(nowMs) })
      .where(eq(sessions.id, session.id))
    return { kind: 'rotated' as const, userId: session.userId, ...rotated }
  })

  if (outcome.kind === 'rotated') {
    const access = await ctx.tokens.issue({ userId: outcome.userId, sessionId: outcome.sessionId }, ctx.now())
    return {
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt,
      refresh: { token: outcome.refreshToken, expiresAt: outcome.refreshTokenExpiresAt },
    }
  }
  if (outcome.kind === 'grace') {
    const access = await ctx.tokens.issue({ userId: outcome.userId, sessionId: outcome.sessionId }, ctx.now())
    return { accessToken: access.token, accessTokenExpiresAt: access.expiresAt, refresh: null }
  }

  const userId = 'session' in outcome && outcome.session ? outcome.session.userId : null
  const severity = outcome.kind === 'reused' ? 'high' : 'low'
  await recordSecurityEvent(ctx.db, ctx.log, {
    severity,
    category: 'auth',
    kind: `refresh_${outcome.kind}`,
    ipHash: meta.ipHash,
    route: meta.route,
    userId,
    requestId: meta.requestId,
    actionTaken: outcome.kind === 'reused' ? 'blocked' : 'none',
  })
  if (outcome.kind === 'expired') throw new HttpError('AUTH_EXPIRED', `Your sign-in has expired. ${REOPEN}`)
  if (outcome.kind === 'suspended') throw new HttpError('ACCOUNT_SUSPENDED', SUSPENDED)
  throw new HttpError('AUTH_INVALID', `Your sign-in is no longer valid. ${REOPEN}`)
}

/** Ends this device's session and every token rotated from it. */
export async function logout(ctx: AppContext, sessionId: string): Promise<void> {
  const [session] = await ctx.db.select({ familyId: sessions.familyId }).from(sessions).where(eq(sessions.id, sessionId))
  if (!session) return
  await revokeFamily(ctx, session.familyId, 'logout')
}

/** Ends the family of the session holding this refresh token (the cookie sent with a logout) */
export async function logoutByRefreshToken(ctx: AppContext, refreshToken: string): Promise<void> {
  const [session] = await ctx.db.select({ familyId: sessions.familyId }).from(sessions).where(eq(sessions.refreshTokenHash, sha256Hex(refreshToken)))
  if (!session) return
  await revokeFamily(ctx, session.familyId, 'logout')
}

async function revokeFamily(ctx: AppContext, familyId: string, reason: string): Promise<void> {
  await ctx.db
    .update(sessions)
    .set({ revokedAt: new Date(ctx.now()), revokedReason: reason })
    .where(and(eq(sessions.familyId, familyId), isNull(sessions.revokedAt)))
}
