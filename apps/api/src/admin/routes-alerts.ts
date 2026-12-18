/**
 * Admin alerts on the Overview (spec 3.7, 5.5 "Overview shows open admin
 * alerts first"):
 *
 *   GET  /alerts?state=open|all&cursor=&limit=  overview.read   newest first, with the open count
 *   POST /alerts/:id/acknowledge  { note }      alerts.receive  once, audited
 *
 * Acknowledging needs alerts.receive: the admins who are told about an alert
 * are the ones who answer for it. Raising and delivering alerts live in
 * services/admin-alerts.ts.
 *
 * Mounted by adminRoutes on /admin/v1 (no path of its own), after
 * auditEveryRequest; authed and perm(...) are on every route, and nothing is
 * r.use()d here (it would run for every admin request that reaches this router).
 */
import { Router } from 'express'
import { alertAckBody, alertsQuery } from '@raffwin/shared/admin-web'
import type { AppContext } from '../context'
import { requestMeta } from '../http/middleware'
import { acknowledgeAlert, listAlerts } from '../services/admin-alerts'
import { adminRouteKit, idParam } from './route-helpers'

export function alertsRoutes(ctx: AppContext): Router {
  const r = Router()
  const { authed, perm, adminId } = adminRouteKit(ctx)

  r.get('/alerts', authed, perm('overview.read'), async (req, res) => {
    const q = alertsQuery.parse(req.query)
    res.set('cache-control', 'no-store')
    res.json(await listAlerts(ctx, { state: q.state, cursor: q.cursor, limit: q.limit }))
  })

  r.post('/alerts/:id/acknowledge', authed, perm('alerts.receive'), async (req, res) => {
    const id = idParam(req)
    const { note } = alertAckBody.parse(req.body)
    res.json(await acknowledgeAlert(ctx, adminId(req), id, note, requestMeta(ctx, req)))
  })

  return r
}
