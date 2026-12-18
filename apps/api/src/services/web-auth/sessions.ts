/**
 * Sessions on the web (spec 1.2 and 8.1): what a sign-in route answers, the
 * device label shown under "Signed-in devices", the list and revoke routes,
 * and the header and Origin checks that guard the cookie routes.
 *
 * The refresh token travels only in the rw_rt cookie: services return it in
 * IssuedSession.cookie and the route turns that into Set-Cookie; it is never
 * in a JSON body.
 */
import { randomUUID } from 'node:crypto'
import { and, desc, eq, gt, inArray, isNull, min, sql } from 'drizzle-orm'
import { CSRF_HEADER_VALUE, type AccountSession, type AuthSession } from '@raffwin/shared'
import type { AppContext, RequestMeta } from '../../context'
import { sessions, type UserRow } from '../../db/schema'
import { HttpError } from '../../lib/http-error'
import { recordSecurityEvent } from '../../lib/security-events'
import { noteUse } from '../analytics'
import { createSession, type SessionTokens } from '../auth'

export { deviceLabel } from './device'

export interface IssuedSession {
  body: AuthSession
  /** The refresh token to put in the cookie; null when no new cookie is set (the rotation grace) */
  cookie: { token: string; expiresAt: number } | null
}

export function issued(tokens: SessionTokens): IssuedSession {
  return {
    body: { accessToken: tokens.accessToken, accessTokenExpiresAt: tokens.accessTokenExpiresAt },
    cookie: { token: tokens.refreshToken, expiresAt: tokens.refreshTokenExpiresAt },
  }
}

/** A new session (a new family) for a player who just proved who they are */
export async function openSession(ctx: AppContext, user: Pick<UserRow, 'id' | 'lastSeenAt'>, meta: RequestMeta): Promise<IssuedSession> {
  const tokens = await createSession(ctx, user.id, randomUUID(), meta)
  // Analytics: a sign-in is a visit (logs its own failures)
  await noteUse(ctx, user.id, user.lastSeenAt)
  return issued(tokens)
}

/** GET /v1/account/sessions: the player's live sessions, the one making the request marked current */
export async function listSessions(ctx: AppContext, user: UserRow, currentSessionId: string): Promise<AccountSession[]> {
  const rows = await ctx.db
    .select({ id: sessions.id, familyId: sessions.familyId, deviceLabel: sessions.deviceLabel, lastUsedAt: sessions.lastUsedAt, createdAt: sessions.createdAt })
    .from(sessions)
    .where(and(eq(sessions.userId, user.id), isNull(sessions.revokedAt), gt(sessions.expiresAt, new Date(ctx.now()))))
    .orderBy(sql`${sessions.lastUsedAt} desc nulls last`, desc(sessions.createdAt))
  // A rotation makes a new row: the device signed in when its family began
  const began = new Map<string, Date>()
  if (rows.length > 0) {
    const families = await ctx.db
      .select({ familyId: sessions.familyId, first: min(sessions.createdAt) })
      .from(sessions)
      .where(and(eq(sessions.userId, user.id), inArray(sessions.familyId, [...new Set(rows.map((r) => r.familyId))])))
      .groupBy(sessions.familyId)
    for (const f of families) if (f.first) began.set(f.familyId, f.first)
  }
  return rows.map((r) => ({
    id: r.id,
    deviceLabel: r.deviceLabel,
    lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
    createdAt: (began.get(r.familyId) ?? r.createdAt).toISOString(),
    current: r.id === currentSessionId,
  }))
}

/** POST /v1/account/sessions/:id/revoke: ends that device (its whole family); 404 when it is not this player's */
export async function revokeSession(ctx: AppContext, user: UserRow, sessionId: string): Promise<void> {
  const [row] = await ctx.db
    .select({ familyId: sessions.familyId })
    .from(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, user.id)))
  if (!row) throw new HttpError('NOT_FOUND', 'That device is not signed in to your account.')
  await ctx.db
    .update(sessions)
    .set({ revokedAt: new Date(ctx.now()), revokedReason: 'revoked_by_player' })
    .where(and(eq(sessions.familyId, row.familyId), eq(sessions.userId, user.id), isNull(sessions.revokedAt)))
}

/** The origins a refresh or logout may come from (spec 8.1.2) */
function allowedOrigins(ctx: AppContext, host: string | undefined): Set<string> {
  const out = new Set<string>()
  const add = (value: string) => {
    try {
      out.add(new URL(value).origin)
    } catch (error) {
      // A malformed entry in CORS_ORIGINS allows nothing; config is checked at start-up
      if (!(error instanceof TypeError)) throw error
    }
  }
  if (ctx.config.PUBLIC_APP_URL) add(ctx.config.PUBLIC_APP_URL)
  if (host) add(`https://${host}`)
  for (const o of ctx.config.CORS_ORIGINS) add(o)
  return out
}

/**
 * The cookie routes (refresh, logout) need X-Raffwin: 1, which a cross-site
 * form cannot send, and, when the browser sent an Origin, one of ours.
 * Refusal: 403 FORBIDDEN and the security event csrf_refused.
 */
export async function checkCookieRequest(
  ctx: AppContext,
  headers: { marker: string | undefined; origin: string | undefined; host: string | undefined },
  meta: RequestMeta,
): Promise<void> {
  const markerOk = headers.marker === CSRF_HEADER_VALUE
  const originOk = headers.origin === undefined || allowedOrigins(ctx, headers.host).has(headers.origin)
  if (markerOk && originOk) return
  await recordSecurityEvent(ctx.db, ctx.log, {
    severity: 'medium',
    category: 'auth',
    kind: 'csrf_refused',
    ipHash: meta.ipHash,
    route: meta.route,
    requestId: meta.requestId,
    details: { marker: markerOk, origin: headers.origin?.slice(0, 200) ?? null },
    actionTaken: 'blocked',
  })
  throw new HttpError('FORBIDDEN', 'This request was refused. Reload the page and try again.')
}
