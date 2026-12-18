/**
 * /v1/public: what anyone may read without signing in (owner: player auth
 * package): GET /config (spec 1.4), the read-only raffle list and detail
 * (spec 5.1), and the one-click email unsubscribe (spec 8.3.2).
 * Mounted by v1Routes at /v1/public, under the 300 a minute /v1 limiter.
 * No route here may use requireAuth, and none may return a personal field.
 */
import { Router } from 'express'
import type { AppContext } from '../context'

export function publicRoutes(_ctx: AppContext): Router {
  const router = Router()
  return router
}
