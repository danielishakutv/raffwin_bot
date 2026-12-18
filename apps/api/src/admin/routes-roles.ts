/**
 * Roles and what they may do (owner: admin package, spec 4.2 and 8.4.5):
 * GET /roles, POST /roles, PUT /roles/:key, POST /roles/:key/archive and
 * PUT /admins/:id/role, all behind perm('roles.manage') as spec 4.2 lists
 * them. The guards themselves (no escalation, super admin only rules, the
 * last super admin) are in roles.ts and admins.ts.
 * Mounted by adminRoutes on /admin/v1 (no path of its own), after
 * auditEveryRequest. authed and perm(...) sit on every route; this router
 * never calls r.use(middleware) without a path.
 */
import type { Request } from 'express'
import { Router } from 'express'
import { adminRoleChangeBody, roleArchiveBody, roleBody, roleUpdateBody } from '@raffwin/shared/admin-web'
import type { AppContext } from '../context'
import { HttpError } from '../lib/http-error'
import { requestMeta } from '../http/middleware'
import * as admins from './admins'
import * as roles from './roles'
import { adminRouteKit, callerOf, idParam } from './route-helpers'

/** :key as a role key; anything else is a 404 */
function keyParam(req: Request): string {
  const key = String(req.params.key ?? '')
  if (!/^[a-z0-9_]{2,40}$/.test(key)) throw new HttpError('NOT_FOUND', 'No such role.')
  return key
}

export function rolesRoutes(ctx: AppContext): Router {
  const r = Router()
  const { authed, perm, adminId } = adminRouteKit(ctx)
  const manage = [authed, perm('roles.manage')]
  const actor = (req: Request): roles.RoleActor => ({ id: adminId(req), ...callerOf(req) })

  r.get('/roles', ...manage, async (_req, res) => {
    res.json(await roles.listRoles(ctx))
  })
  r.post('/roles', ...manage, async (req, res) => {
    res.status(201).json(await roles.createRole(ctx, actor(req), roleBody.parse(req.body), requestMeta(ctx, req)))
  })
  r.put('/roles/:key', ...manage, async (req, res) => {
    res.json(await roles.updateRole(ctx, actor(req), keyParam(req), roleUpdateBody.parse(req.body), requestMeta(ctx, req)))
  })
  r.post('/roles/:key/archive', ...manage, async (req, res) => {
    const { reason } = roleArchiveBody.parse(req.body)
    res.json(await roles.archiveRole(ctx, actor(req), keyParam(req), reason, requestMeta(ctx, req)))
  })
  r.put('/admins/:id/role', ...manage, async (req, res) => {
    res.json(await admins.changeRole(ctx, actor(req), idParam(req), adminRoleChangeBody.parse(req.body), requestMeta(ctx, req)))
  })

  return r
}
