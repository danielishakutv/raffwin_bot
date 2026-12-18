/**
 * /v1/inbox: the player's in-app messages (spec 3.4).
 *   GET  /        a page, newest first (?cursor=&limit=), plus the unread count
 *   POST /read    { ids? }: these, or every unread message; answers { unread }
 * Mounted by v1Routes at /v1/inbox, under the 300 a minute /v1 limiter.
 */
import { Router } from 'express'
import { inboxReadBody } from '@raffwin/shared/messaging'
import { cursorQuery } from '@raffwin/shared/schemas'
import type { AppContext } from '../context'
import { listInbox, markInboxRead } from '../services/messaging/inbox'
import { authOf, requireAuth } from './middleware'

export function inboxRoutes(ctx: AppContext): Router {
  const router = Router()
  const authed = requireAuth(ctx)

  router.get('/', authed, async (req, res) => {
    res.set('cache-control', 'no-store')
    res.json(await listInbox(ctx, authOf(req).user.id, cursorQuery.parse(req.query)))
  })

  router.post('/read', authed, async (req, res) => {
    const body = inboxReadBody.parse(req.body ?? {})
    res.json(await markInboxRead(ctx, authOf(req).user.id, body.ids))
  })

  return router
}
