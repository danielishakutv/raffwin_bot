/**
 * The admin team (owner: admin package, spec 4.2 and 8.4.5): the team list
 * and at-risk requests (/team*), admin accounts (/admins*), making a player
 * an admin (/users/:id/make-admin), and the player routes added for players
 * without Telegram (spec 8.4.6): /users/export.csv and /users/:id/claim-link.
 * Mounted by adminRoutes on /admin/v1 before the core routes, after
 * auditEveryRequest, so /users/export.csv is matched here before /users/:id.
 * PUT /admins/:id/role lives in routes-roles.ts with the rest of the role work.
 */
import type { Request } from 'express'
import { Router } from 'express'
import { z } from 'zod'
import { claimLinkBody } from '@raffwin/shared/admin-web'
import type { AppContext } from '../context'
import { requestMeta } from '../http/middleware'
import * as admins from './admins'
import * as ops from './operations'
import * as risk from './risk'
import { adminRouteKit, callerOf, idParam } from './route-helpers'

export function adminsRoutes(ctx: AppContext): Router {
  const r = Router()
  const { authed, perm, adminId } = adminRouteKit(ctx)
  const actor = (req: Request): admins.AdminActor => ({ id: adminId(req), ...callerOf(req) })

  /* Team: any admin can ask to mark another at risk; a second admin agrees in Approvals */

  r.get('/team', authed, async (req, res) => {
    res.json(await risk.team(ctx, adminId(req)))
  })
  r.post('/team/:id/risk', authed, async (req, res) => {
    const { reason } = risk.riskBody.parse(req.body)
    res.status(202).json(await risk.requestRisk(ctx, adminId(req), idParam(req), 'admin_risk_flag', reason))
  })
  r.post('/team/:id/clear-risk', authed, async (req, res) => {
    const { reason } = risk.riskBody.parse(req.body)
    res.status(202).json(await risk.requestRisk(ctx, adminId(req), idParam(req), 'admin_risk_clear', reason))
  })

  /* Players without Telegram (spec 8.4.6) ------------------------------------ */

  // The players list as a file: same search and filters as GET /users, without its 100-row page
  r.get('/users/export.csv', authed, perm('users.read'), async (req, res) => {
    const q = z.string().max(100).default('').parse(req.query.q ?? '')
    const filter = z.enum(ops.USER_FILTERS).optional().parse(req.query.filter || undefined)
    const tag = z.string().uuid().optional().parse(req.query.tag || undefined)
    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="players${filter ? `-${filter}` : ''}.csv"`)
    res.setHeader('Cache-Control', 'no-store')
    res.send(await ops.exportUsersCsv(ctx, q, filter, tag))
  })
  // A one-time account link, shown once, for a Telegram player nobody can reach
  r.post('/users/:id/claim-link', authed, perm('users.claim_link'), async (req, res) => {
    const { reason } = claimLinkBody.parse(req.body)
    res.json(await ops.makeClaimLink(ctx, adminId(req), idParam(req), reason, requestMeta(ctx, req)))
  })

  // Make this player an admin: bound to their Telegram account at once
  r.post('/users/:id/make-admin', authed, perm('admins.manage'), async (req, res) => {
    res.status(201).json(await admins.createFromPlayer(ctx, actor(req), idParam(req), admins.fromPlayerBody.parse(req.body)))
  })

  /* Admin accounts (admins.manage; super admin accounts for super admins only) */

  r.get('/admins', authed, perm('admins.manage'), async (_req, res) => {
    res.json(await admins.list(ctx))
  })
  r.post('/admins', authed, perm('admins.manage'), async (req, res) => {
    res.status(201).json(await admins.create(ctx, actor(req), admins.createBody.parse(req.body)))
  })
  r.post('/admins/:id/reset-password', authed, perm('admins.manage'), async (req, res) => {
    res.json(await admins.resetPassword(ctx, actor(req), idParam(req)))
  })
  r.post('/admins/:id/disable', authed, perm('admins.manage'), async (req, res) => {
    res.json(await admins.setStatus(ctx, actor(req), idParam(req), 'disabled'))
  })
  r.post('/admins/:id/enable', authed, perm('admins.manage'), async (req, res) => {
    res.json(await admins.setStatus(ctx, actor(req), idParam(req), 'active'))
  })

  return r
}
