/**
 * Provider keys and settings for Paystack, Termii and ZeptoMail (owner:
 * messaging package, spec 3.2 and 8.3.4 to 8.3.5): GET /integrations,
 * PUT /integrations/:key, POST /integrations/:key/test, all with
 * perm('integrations.manage'). Wrap listIntegrations, saveIntegration and
 * recordIntegrationTest from services/integrations.ts.
 * Mounted by adminRoutes on /admin/v1 (no path of its own), after
 * auditEveryRequest. Use adminRouteKit(ctx) from ./route-helpers for
 * authed, perm, adminId, isSuper, can and askOrRun, put authed and perm(...)
 * on every route, and never call r.use(middleware) without a path here
 * (it would run for every admin request that reaches this router).
 */
import { Router } from 'express'
import type { AppContext } from '../context'

export function integrationsRoutes(_ctx: AppContext): Router {
  const r = Router()
  return r
}
