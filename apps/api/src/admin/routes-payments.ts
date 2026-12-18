/**
 * In-app payment orders for the admin (spec 2, 8.2.8, 8.2.11):
 *
 *   GET  /payments              payments.read   paged, filter by status, search
 *   GET  /payments/summary      payments.read   Paystack fees and flagged money
 *   GET  /payments/:id          payments.read   one order with its webhook events
 *   POST /payments/:id/recheck  payments.manage settle once more, now
 *   POST /payments/:id/resolve  payments.manage credit or mark refunded a flagged order
 *
 * Mounted by adminRoutes on /admin/v1 (no path of its own), after
 * auditEveryRequest; authed and perm(...) are on every route, and nothing is
 * r.use()d here (it would run for every admin request that reaches this router).
 */
import { Router } from 'express'
import { paymentResolveBody, paymentsQuery, periodQuery } from '@raffwin/shared/admin-web'
import type { AppContext } from '../context'
import { requestMeta } from '../http/middleware'
import { listPayments, paymentDetail, paymentsSummary, recheckPayment, resolvePayment } from './payments'
import { adminRouteKit, idParam } from './route-helpers'

export function paymentsRoutes(ctx: AppContext): Router {
  const r = Router()
  const { authed, perm, adminId, isSuper } = adminRouteKit(ctx)

  r.get('/payments', authed, perm('payments.read'), async (req, res) => {
    const q = paymentsQuery.parse(req.query)
    res.json(await listPayments(ctx, { status: q.status, q: q.q || undefined, cursor: q.cursor, limit: q.limit }))
  })
  // Before /payments/:id, which would otherwise take "summary" as an id
  r.get('/payments/summary', authed, perm('payments.read'), async (req, res) => {
    const q = periodQuery.parse(req.query)
    res.json(await paymentsSummary(ctx, { from: q.from ? new Date(q.from) : null, to: q.to ? new Date(q.to) : null }))
  })
  r.get('/payments/:id', authed, perm('payments.read'), async (req, res) => {
    res.json(await paymentDetail(ctx, idParam(req)))
  })
  r.post('/payments/:id/recheck', authed, perm('payments.manage'), async (req, res) => {
    res.json(await recheckPayment(ctx, adminId(req), idParam(req), requestMeta(ctx, req).ipHash))
  })
  r.post('/payments/:id/resolve', authed, perm('payments.manage'), async (req, res) => {
    const body = paymentResolveBody.parse(req.body)
    res.json(await resolvePayment(ctx, { id: adminId(req), isSuper: isSuper(req) }, idParam(req), body, requestMeta(ctx, req).ipHash))
  })

  return r
}
