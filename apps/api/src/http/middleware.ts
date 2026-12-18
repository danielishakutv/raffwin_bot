import { AUTH_MESSAGES } from '@raffwin/shared'
import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { and, eq, gt, isNull } from 'drizzle-orm'
import { ZodError } from 'zod'
import type { ApiErrorBody } from '@raffwin/shared'
import type { AppContext, RequestMeta } from '../context'
import { sessions, users, type UserRow } from '../db/schema'
import { hashClientIp } from '../lib/crypto'
import { HttpError } from '../lib/http-error'
import { recordSecurityEvent } from '../lib/security-events'
import { noteUse } from '../services/analytics'
import { ACTIVITY_REFRESH_MS, touchActivity } from '../services/engagement'

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- Express's own extension point
  namespace Express {
    interface Request {
      /** Set by requireAuth */
      auth?: { user: UserRow; sessionId: string }
    }
  }
}

/** The caller on a route behind requireAuth. */
export function authOf(req: Request): { user: UserRow; sessionId: string } {
  if (!req.auth) throw new Error('authOf() used on a route without requireAuth')
  return req.auth
}

export function requestMeta(ctx: AppContext, req: Request): RequestMeta {
  return {
    // IPv6 by its /64, so a client cannot dodge the per-IP code and sign-in limits by rotating addresses
    ipHash: hashClientIp(req.ip, ctx.config.IP_HASH_SALT),
    userAgent: req.get('user-agent') ?? null,
    requestId: String(req.id ?? ''),
    route: `${req.method} ${req.baseUrl}${req.route?.path ?? req.path}`,
  }
}

/** Bearer access token -> live session -> active user, or a typed 401/403. */
export function requireAuth(ctx: AppContext): RequestHandler {
  return async (req, _res, next) => {
    const header = req.get('authorization') ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!token) throw new HttpError('AUTH_INVALID', 'Sign in again.')

    const result = await ctx.tokens.verify(token)
    if (!result.ok) {
      if (result.reason === 'expired') throw new HttpError('AUTH_EXPIRED', 'Your session expired. Refreshing.')
      await recordSecurityEvent(ctx.db, ctx.log, {
        severity: 'medium',
        category: 'auth',
        kind: 'access_token_invalid',
        ...pickMeta(requestMeta(ctx, req)),
      })
      throw new HttpError('AUTH_INVALID', 'Sign in again.')
    }

    // The session check makes logout and reuse-revocation take effect immediately
    const [row] = await ctx.db
      .select({ user: users, lastUsedAt: sessions.lastUsedAt })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(
        and(
          eq(sessions.id, result.claims.sessionId),
          eq(sessions.userId, result.claims.userId),
          isNull(sessions.revokedAt),
          gt(sessions.expiresAt, new Date(ctx.now())),
        ),
      )
    if (!row) throw new HttpError('AUTH_INVALID', 'Your sign-in is no longer valid. Close Raffle Win and open it again.')
    if (row.user.status !== 'active') {
      throw new HttpError('ACCOUNT_SUSPENDED', AUTH_MESSAGES.accountSuspended)
    }
    req.auth = { user: row.user, sessionId: result.claims.sessionId }
    await noteSessionUse(ctx, result.claims.sessionId, row.lastUsedAt)
    await noteActivity(ctx, row.user)
    next()
  }
}

/** How stale sessions.last_used_at may get before a request moves it (the sessions list shows it) */
const SESSION_USE_REFRESH_MS = 5 * 60_000

/**
 * sessions.last_used_at (spec 8.1.3): set by the first request a session
 * authenticates, so a rotated-to session that is still null was never
 * received by the client and its refresh may be replayed; after that it is
 * moved at most every 5 minutes for "Signed-in devices". Not swallowed: the
 * first mark decides how a later refresh is treated.
 */
async function noteSessionUse(ctx: AppContext, sessionId: string, lastUsedAt: Date | null): Promise<void> {
  const now = ctx.now()
  if (lastUsedAt && now - lastUsedAt.getTime() < SESSION_USE_REFRESH_MS) return
  await ctx.db.update(sessions).set({ lastUsedAt: new Date(now) }).where(eq(sessions.id, sessionId))
}

/**
 * Using the app counts as being here: after 5 quiet minutes, one UPDATE moves
 * last_seen_at and the reminder schedule. It never fails the request; a
 * failure only costs an early reminder, and the log says so.
 */
async function noteActivity(ctx: AppContext, user: UserRow): Promise<void> {
  const seen = user.lastSeenAt?.getTime() ?? 0
  if (ctx.now() - seen < ACTIVITY_REFRESH_MS) return
  try {
    await touchActivity(ctx, user.id)
  } catch (error) {
    ctx.log.error({ err: error, userId: user.id }, 'could not record activity; reminders may come early')
  }
  // Analytics: a 5-minute stretch of use, or a new visit after 30 quiet minutes (logs its own failures)
  await noteUse(ctx, user.id, user.lastSeenAt)
}

function pickMeta(meta: RequestMeta) {
  return { ipHash: meta.ipHash, route: meta.route, requestId: meta.requestId }
}

export function notFound(_req: Request, _res: Response, next: NextFunction): void {
  next(new HttpError('NOT_FOUND', 'No such endpoint.'))
}

/** One error format for every failure; unexpected errors are logged with the request id. */
export function errorHandler(ctx: AppContext) {
  return (error: unknown, req: Request, res: Response, _next: NextFunction): void => {
    const requestId = String(req.id ?? '')
    let status = 500
    let body: ApiErrorBody = {
      error: { code: 'SERVER_ERROR', message: 'Something went wrong on our side. Please try again.', requestId },
    }

    if (error instanceof HttpError) {
      status = error.status
      body = { error: { code: error.code, message: error.message, fields: error.fields, requestId } }
    } else if (error instanceof ZodError) {
      status = 400
      const fields: Record<string, string> = {}
      for (const issue of error.issues) {
        const key = issue.path.join('.') || 'body'
        fields[key] ??= issue.message
      }
      body = { error: { code: 'INVALID_INPUT', message: 'Check the highlighted fields.', fields, requestId } }
    } else if (isBodyParserError(error)) {
      status = error.status
      body = {
        error: {
          code: 'INVALID_INPUT',
          message: error.type === 'entity.too.large' ? 'That request is too large.' : 'The request body is not valid JSON.',
          requestId,
        },
      }
    } else {
      ctx.log.error({ err: error, requestId, route: `${req.method} ${req.originalUrl}` }, 'unhandled error')
    }
    res.status(status).json(body)
  }
}

function isBodyParserError(error: unknown): error is { status: number; type: string } {
  const e = error as { status?: unknown; type?: unknown }
  return typeof e?.status === 'number' && typeof e?.type === 'string' && e.type.startsWith('entity.')
}
