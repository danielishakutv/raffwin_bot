import { randomUUID, timingSafeEqual } from 'node:crypto'
import { webhookCallback } from 'grammy'
import { createBot } from './bot/bot'
import cors from 'cors'
import express, { type Express, type RequestHandler } from 'express'
import { rateLimit } from 'express-rate-limit'
import helmet from 'helmet'
import { pinoHttp } from 'pino-http'
import { sql } from 'drizzle-orm'
import type { ApiErrorBody } from '@raffwin/shared'
import pkg from '../package.json' with { type: 'json' }
import { adminRoutes } from './admin/routes'
import type { AppContext } from './context'
import { errorHandler, notFound, requestMeta } from './http/middleware'
import { mountPaystackWebhook } from './http/paystack-webhook'
import { mountRelay, RELAY_MOUNT, relayPrefix } from './http/relay'
import { v1Routes } from './http/routes'
import { recordSecurityEvent } from './lib/security-events'

export interface AppOptions {
  /**
   * Requests per minute per IP: all of /v1 (and /admin/v1), the sign-in
   * endpoints on their own, and the Paystack webhook (default 600).
   */
  rateLimits?: { global: number; auth: number; webhook?: number }
}

/**
 * The player sign-in routes that get the strict limiter (spec 8.1.1): every
 * route that checks a password or a code, or starts sending one. /v1/auth/refresh
 * and /v1/auth/logout are left to the /v1 limiter: every open tab refreshes on
 * its own, and a strict limit there would sign people out. One limiter
 * instance, so the budget is shared across these paths, as it was for /v1/auth.
 */
export const STRICT_AUTH_PATHS = [
  '/v1/auth/signup',
  '/v1/auth/login',
  '/v1/auth/reset',
  '/v1/auth/claim',
  '/v1/auth/code',
  '/v1/auth/telegram',
] as const

export function createApp(ctx: AppContext, options: AppOptions = {}): Express {
  const limits = options.rateLimits ?? { global: 300, auth: 20 }
  const relay = relayPrefix(ctx)
  const app = express()
  app.disable('x-powered-by')
  app.set('trust proxy', parseTrustProxy(ctx.config.TRUST_PROXY))

  app.use(
    pinoHttp({
      logger: ctx.log,
      genReqId: (_req, res) => {
        const id = randomUUID()
        res.setHeader('X-Request-Id', id)
        return id
      },
      // Health checks every minute from the watchdog would drown everything else
      autoLogging: { ignore: (req) => req.url === '/health' },
      // The relay's path is never written to a log
      serializers: { req: (req: { url?: string }) => (relay && req.url?.startsWith(relay) ? { ...req, url: `${RELAY_MOUNT}/*${req.url.slice(relay.length)}` } : req) },
    }),
  )
  app.use(helmet())
  app.use(
    cors({
      origin: ctx.config.CORS_ORIGINS,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      // X-Raffwin marks a request the app itself made: refresh and logout require it (spec 1.2)
      allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key', 'X-Raffwin'],
      exposedHeaders: ['X-Request-Id'],
      maxAge: 600,
    }),
  )
  // Before the JSON parser: the relay's and Paystack's signatures cover the raw body
  mountRelay(ctx, app, limiter(ctx, limits.global, 'relay'))
  mountPaystackWebhook(ctx, app, limiter(ctx, limits.webhook ?? 600, 'paystack_webhook'))
  app.use(express.json({ limit: '16kb' }))

  app.get('/health', async (_req, res) => {
    let db: 'up' | 'down' = 'up'
    try {
      await ctx.db.execute(sql`select 1`)
    } catch (error) {
      ctx.log.error({ err: error }, 'health: database unreachable')
      db = 'down'
    }
    res.status(db === 'up' ? 200 : 503).json({
      ok: db === 'up',
      db,
      env: ctx.config.NODE_ENV,
      version: pkg.version,
      commit: ctx.config.GIT_COMMIT,
    })
  })

  // Only with a bot token (and a webhook secret and app address); without one nothing Telegram is mounted
  mountBotWebhook(ctx, app)

  app.use('/v1', limiter(ctx, limits.global, 'global'))
  app.use([...STRICT_AUTH_PATHS], limiter(ctx, limits.auth, 'auth'))
  // Guessing voucher codes: per address here, per player in services/vouchers.ts
  app.use('/v1/vouchers', limiter(ctx, limits.auth, 'voucher'))
  app.use('/v1', v1Routes(ctx))

  app.use('/admin/v1', limiter(ctx, limits.global, 'admin'))
  app.use('/admin/v1/auth/ticket', limiter(ctx, limits.auth, 'admin_login'))
  app.use('/admin/v1/auth/web', limiter(ctx, limits.auth, 'admin_web_login'))
  // Password reset (request, check, complete) and trusted-device sign-in: guessable secrets (spec 8.4.4)
  app.use('/admin/v1/auth/reset', limiter(ctx, limits.auth, 'admin_reset'))
  app.use('/admin/v1/auth/device', limiter(ctx, limits.auth, 'admin_device'))
  // Password and authenticator checks behind a session (ADM-2); also limited per admin in secret-guard.ts
  app.use(['/admin/v1/me/password', '/admin/v1/me/email/start', '/admin/v1/me/totp'], limiter(ctx, limits.auth, 'admin_me_secrets'))
  app.use('/admin/v1', adminRoutes(ctx))

  app.use(notFound)
  app.use(errorHandler(ctx))
  return app
}

function limiter(ctx: AppContext, perMinute: number, name: string): RequestHandler {
  return rateLimit({
    windowMs: 60_000,
    limit: perMinute,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (req, res) => {
      const meta = requestMeta(ctx, req)
      void recordSecurityEvent(ctx.db, ctx.log, {
        severity: 'low',
        category: 'ratelimit',
        kind: `ratelimit_${name}`,
        ipHash: meta.ipHash,
        route: meta.route,
        requestId: meta.requestId,
        actionTaken: 'throttled',
      })
      const body: ApiErrorBody = {
        error: { code: 'RATE_LIMITED', message: 'Too many requests. Wait a minute and try again.', requestId: meta.requestId },
      }
      res.status(429).json(body)
    },
  })
}

/**
 * POST /telegram/webhook (Apache serves it as /api/telegram/webhook). Mounted
 * only when the env names a secret and a bot token; a request without that secret is recorded
 * and refused before grammY sees it.
 */
function mountBotWebhook(ctx: AppContext, app: Express): void {
  const secret = ctx.config.TELEGRAM_WEBHOOK_SECRET
  const appUrl = ctx.config.PUBLIC_APP_URL
  // No BOT_TOKEN (optional since the web app): there is no bot to hand updates to
  const token = ctx.config.BOT_TOKEN
  if (!secret || !appUrl || !token) return
  const bot = createBot({ token, appUrl, envLabel: ctx.config.NODE_ENV, log: ctx.log, app: ctx })
  const handle = webhookCallback(bot, 'express', { secretToken: secret, onTimeout: 'return', timeoutMilliseconds: 9_000 })
  app.post('/telegram/webhook', async (req, res, next) => {
    const given = req.get('x-telegram-bot-api-secret-token') ?? ''
    const ok = given.length === secret.length && timingSafeEqual(Buffer.from(given), Buffer.from(secret))
    if (!ok) {
      const meta = requestMeta(ctx, req)
      await recordSecurityEvent(ctx.db, ctx.log, {
        severity: 'high',
        category: 'webhook',
        kind: 'webhook_bad_secret',
        ipHash: meta.ipHash,
        route: meta.route,
        requestId: meta.requestId,
        actionTaken: 'blocked',
      })
      res.status(401).end()
      return
    }
    return handle(req, res).catch(next)
  })
}

function parseTrustProxy(value: string): boolean | number | string {
  if (value === 'true') return true
  if (value === 'false') return false
  if (/^\d+$/.test(value)) return Number(value)
  return value
}
