/**
 * /v1/account: a signed-in player's own sign-in details (owner: player auth
 * package, spec 1.4 and 8.1.9 to 8.1.11): add or change a phone or email,
 * change or first set the password, list and end sessions.
 * Mounted by v1Routes at /v1/account, under the 300 a minute /v1 limiter.
 *
 * Every route here is authed: add requireAuth(ctx) to each route (or
 * router.use(requireAuth(ctx)) at the top of this router, which only affects
 * this router because it is mounted on its own path).
 */
import { Router } from 'express'
import type { AppContext } from '../context'

export function accountRoutes(_ctx: AppContext): Router {
  const router = Router()
  return router
}
