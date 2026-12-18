/**
 * In-app payment orders for the admin (owner: payments package, spec 2 and
 * 8.2.8, 8.2.11): GET /payments, GET /payments/summary, GET /payments/:id
 * (perm('payments.read')), POST /payments/:id/recheck and
 * POST /payments/:id/resolve (perm('payments.manage')). Declare
 * /payments/summary before /payments/:id.
 * Mounted by adminRoutes on /admin/v1 (no path of its own), after
 * auditEveryRequest. Use adminRouteKit(ctx) from ./route-helpers for
 * authed, perm, adminId, isSuper, can and askOrRun, put authed and perm(...)
 * on every route, and never call r.use(middleware) without a path here
 * (it would run for every admin request that reaches this router).
 */
import { Router } from 'express'
import type { AppContext } from '../context'

export function paymentsRoutes(_ctx: AppContext): Router {
  const r = Router()
  return r
}
