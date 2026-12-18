/**
 * /v1/public: what anyone may read without signing in (owner: player auth
 * package): GET /config (spec 1.4), the read-only raffle list and detail
 * (spec 5.1), and the one-click email unsubscribe (spec 8.3.2).
 * Mounted by v1Routes at /v1/public, under the 300 a minute /v1 limiter.
 * No route here may use requireAuth, and none may return a personal field.
 */
import { Router, type Request, type Response } from 'express'
import { unsubscribeQuery } from '@raffwin/shared/web-auth'
import type { AppContext } from '../context'
import { CONFIG_CACHE_MS, publicConfig, publicRaffle, publicRaffles, RAFFLES_CACHE_MS, unsubscribe, unsubscribePage } from '../services/web-auth/public'

export function publicRoutes(ctx: AppContext): Router {
  const router = Router()

  router.get('/config', async (_req, res) => {
    res.set('Cache-Control', `public, max-age=${CONFIG_CACHE_MS / 1000}`)
    res.json(await publicConfig(ctx))
  })

  router.get('/raffles', async (_req, res) => {
    res.set('Cache-Control', `public, max-age=${RAFFLES_CACHE_MS / 1000}`)
    res.json(await publicRaffles(ctx))
  })

  router.get('/raffles/:id', async (req, res) => {
    res.set('Cache-Control', `public, max-age=${RAFFLES_CACHE_MS / 1000}`)
    res.json(await publicRaffle(ctx, req.params.id))
  })

  /**
   * The link in a marketing email (GET), and the one-click form mail apps
   * send (POST, RFC 8058). Answers a plain page either way, never JSON: a
   * person reads it.
   */
  const unsubscribeHandler = async (req: Request, res: Response) => {
    const query = unsubscribeQuery.safeParse(req.query)
    const ok = query.success ? await unsubscribe(ctx, query.data.u) : false
    res.status(ok ? 200 : 400).set('Cache-Control', 'no-store').type('html').send(unsubscribePage(ok))
  }
  router.get('/unsubscribe', unsubscribeHandler)
  router.post('/unsubscribe', unsubscribeHandler)

  return router
}
