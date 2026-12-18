/**
 * Roles and what they may do (owner: admin package, spec 4.2 and 8.4.5):
 * GET /roles, POST /roles, PUT /roles/:key, POST /roles/:key/archive and
 * PUT /admins/:id/role, all with perm('roles.manage') (assigning a role:
 * perm('admins.manage') as the spec decides).
 * Mounted by adminRoutes on /admin/v1 (no path of its own), after
 * auditEveryRequest. Use adminRouteKit(ctx) from ./route-helpers for
 * authed, perm, adminId, isSuper, can and askOrRun, put authed and perm(...)
 * on every route, and never call r.use(middleware) without a path here
 * (it would run for every admin request that reaches this router).
 */
import { Router } from 'express'
import type { AppContext } from '../context'

export function rolesRoutes(_ctx: AppContext): Router {
  const r = Router()
  return r
}
