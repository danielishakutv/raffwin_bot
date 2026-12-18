/**
 * Messages to players from the admin (owner: messaging package, spec 3.5):
 * broadcasts (/broadcasts*, and POST /broadcasts/preview to come), the
 * outbox listing (/notifications) and the reminder settings (/engagement).
 * Mounted by adminRoutes on /admin/v1, after auditEveryRequest.
 *
 * Today this holds the existing handlers, moved here unchanged.
 */
import { Router } from 'express'
import { z } from 'zod'
import { broadcastBody, engagementBody } from '@raffwin/shared/admin-schemas'
import { cursorQuery } from '@raffwin/shared/schemas'
import type { AppContext } from '../context'
import { NOTIFICATION_KINDS } from '../db/schema'
import * as messages from './messages'
import { adminRouteKit, idParam, uuid } from './route-helpers'
import { adminOf } from './session'

export function broadcastRoutes(ctx: AppContext): Router {
  const r = Router()
  const { authed, perm, adminId } = adminRouteKit(ctx)

  r.post('/broadcasts', authed, perm('messages.send'), async (req, res) => {
    res.status(201).json(await messages.createAdminBroadcast(ctx, adminOf(req).user, broadcastBody.parse(req.body)))
  })
  r.get('/broadcasts', authed, perm('messages.read'), async (_req, res) => {
    res.json(await messages.listBroadcasts(ctx))
  })
  r.post('/broadcasts/:id/cancel', authed, perm('messages.send'), async (req, res) => {
    res.json(await messages.cancelBroadcast(ctx, adminId(req), idParam(req)))
  })
  r.get('/notifications', authed, perm('messages.read'), async (req, res) => {
    const base = cursorQuery.parse(req.query)
    const kind = z.enum(NOTIFICATION_KINDS).optional().parse(req.query.kind || undefined)
    const status = z.enum(messages.NOTIFICATION_STATUSES).optional().parse(req.query.status || undefined)
    const userId = uuid.optional().parse(req.query.userId || undefined)
    res.json(await messages.listNotifications(ctx, { ...base, kind, status, userId }))
  })
  r.get('/engagement', authed, perm('messages.read'), async (_req, res) => {
    res.json(await messages.getEngagement(ctx))
  })
  r.put('/engagement', authed, perm('engagement.write'), async (req, res) => {
    res.json(await messages.putEngagement(ctx, adminId(req), engagementBody.parse(req.body)))
  })

  return r
}
