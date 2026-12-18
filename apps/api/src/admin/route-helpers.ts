/**
 * What every /admin/v1 router file needs, in one place, so each package's
 * router (routes-*.ts) is written the same way as admin/routes.ts:
 *
 *   const { authed, perm, adminId, isSuper, askOrRun, caller } = adminRouteKit(ctx)
 *   router.get('/books/accounts', authed, perm('books.read'), async (req, res) => { ... })
 *
 * auditEveryRequest runs once, in adminRoutes, before any router file: every
 * admin request, reads included, is audited without a router doing anything.
 *
 * Router files are mounted on /admin/v1 without a path of their own, one
 * after another (admin/routes.ts). So a router file must never call
 * router.use(middleware) without a path: that middleware would run for every
 * admin request that reaches it, including other packages' routes. Put
 * authed and perm(...) on each route instead.
 */
import type { Request, RequestHandler, Response } from 'express'
import { z } from 'zod'
import type { AppContext } from '../context'
import { HttpError } from '../lib/http-error'
import { executeDirect, requestApproval } from './approvals'
import { can, type Permission, type PermissionCaller } from './permissions'
import { adminOf, requireAdmin, requirePermission } from './session'

export const uuid = z.string().uuid()

/** The :id route parameter as a uuid; anything else is a 404, never a 500 */
export function idParam(req: Request): string {
  const parsed = uuid.safeParse(req.params.id)
  if (!parsed.success) throw new HttpError('NOT_FOUND', 'Not found.')
  return parsed.data
}

/** The caller of a route behind requireAdmin, as can() takes it */
export function callerOf(req: Request): PermissionCaller {
  const admin = adminOf(req)
  return { role: admin.user.role, permissions: admin.permissions }
}

// AdminMe (the signed-in admin as the client sees it) is built only by
// session.ts adminMe / callerMe, which read the role name and the protect state
// from the database. Nothing here builds one, so no route can return a stale copy.

type ApprovalAction = Parameters<typeof requestApproval>[2]

export interface AdminRouteKit {
  /** requireAdmin: a live admin session, or 401 AUTH_INVALID */
  authed: RequestHandler
  /** requirePermission: the caller's role holds `permission`, or 403 FORBIDDEN plus a security event */
  perm: (permission: Permission) => RequestHandler
  /** The caller's admin id (authed routes only) */
  adminId: (req: Request) => string
  /** The caller's role is super_admin (the system role) */
  isSuper: (req: Request) => boolean
  /** An inline permission check, for a route whose rule is more than one permission */
  can: (req: Request, permission: Permission) => boolean
  /** Super admins act at once (still recorded); everyone else queues it for a second admin */
  askOrRun: <A extends ApprovalAction>(
    req: Request,
    res: Response,
    action: A,
    payload: Parameters<typeof requestApproval<A>>[3],
    reason: string,
  ) => Promise<void>
}

export function adminRouteKit(ctx: AppContext): AdminRouteKit {
  const adminId = (req: Request) => adminOf(req).user.id
  const isSuper = (req: Request) => adminOf(req).user.role === 'super_admin'
  return {
    authed: requireAdmin(ctx),
    perm: (permission) => requirePermission(ctx, permission),
    adminId,
    isSuper,
    can: (req, permission) => can(callerOf(req), permission),
    askOrRun: async (req, res, action, payload, reason) => {
      if (isSuper(req)) res.status(200).json(await executeDirect(ctx, adminId(req), action, payload, reason))
      else res.status(202).json(await requestApproval(ctx, adminId(req), action, payload, reason))
    },
  }
}
