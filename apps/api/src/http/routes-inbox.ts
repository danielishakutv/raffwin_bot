/**
 * /v1/inbox: the player's in-app messages (owner: messaging package, spec
 * 3.4): GET / (a page plus the unread count) and POST /read.
 * Mounted by v1Routes at /v1/inbox, under the 300 a minute /v1 limiter.
 * Every route here is authed (requireAuth from ./middleware).
 */
import { Router } from 'express'
import type { AppContext } from '../context'

export function inboxRoutes(_ctx: AppContext): Router {
  const router = Router()
  return router
}
