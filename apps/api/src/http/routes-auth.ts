/**
 * /v1/auth: how a player gets and keeps a session (owner: player auth
 * package, spec 1.4). Mounted by v1Routes at /v1/auth.
 *
 * Limiters (app.ts, spec 8.1.1): the strict per-IP limiter covers
 * /signup, /login, /reset, /claim, /code and /telegram; /refresh and /logout
 * sit only under the 300 a minute /v1 limiter, because every open tab
 * refreshes on its own.
 *
 * Today this holds the Telegram-era handlers, moved here unchanged.
 */
import { Router } from 'express'
import { refreshBody, telegramAuthBody } from '@raffwin/shared/schemas'
import type { AppContext } from '../context'
import * as auth from '../services/auth'
import { authOf, requestMeta, requireAuth } from './middleware'

export function authRoutes(ctx: AppContext): Router {
  const router = Router()
  const authed = requireAuth(ctx)

  router.post('/telegram', async (req, res) => {
    const { initData } = telegramAuthBody.parse(req.body)
    res.json(await auth.loginWithInitData(ctx, initData, requestMeta(ctx, req)))
  })

  router.post('/refresh', async (req, res) => {
    const { refreshToken } = refreshBody.parse(req.body)
    res.json(await auth.refreshSession(ctx, refreshToken, requestMeta(ctx, req)))
  })

  router.post('/logout', authed, async (req, res) => {
    await auth.logout(ctx, authOf(req).sessionId)
    res.status(204).end()
  })

  return router
}
