/**
 * The admin team (owner: admin package, spec 4.2 and 8.4.5): the team list
 * and at-risk requests (/team*), admin accounts (/admins*), and making a
 * player an admin (/users/:id/make-admin). Mounted by adminRoutes on
 * /admin/v1, after auditEveryRequest. PUT /admins/:id/role lives in
 * routes-roles.ts with the rest of the role work.
 *
 * Today this holds the existing handlers, moved here unchanged.
 */
import { Router } from 'express'
import type { AppContext } from '../context'
import * as admins from './admins'
import * as risk from './risk'
import { adminRouteKit, idParam } from './route-helpers'

export function adminsRoutes(ctx: AppContext): Router {
  const r = Router()
  const { authed, perm, adminId } = adminRouteKit(ctx)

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

  // Make this player an admin (super admin): bound to their Telegram account at once
  r.post('/users/:id/make-admin', authed, perm('admins.manage'), async (req, res) => {
    res.status(201).json(await admins.createFromPlayer(ctx, adminId(req), idParam(req), admins.fromPlayerBody.parse(req.body)))
  })

  /* Admins (super_admin) ---------------------------------------------------- */

  r.get('/admins', authed, perm('admins.manage'), async (_req, res) => {
    res.json(await admins.list(ctx))
  })
  r.post('/admins', authed, perm('admins.manage'), async (req, res) => {
    res.status(201).json(await admins.create(ctx, adminId(req), admins.createBody.parse(req.body)))
  })
  r.post('/admins/:id/reset-password', authed, perm('admins.manage'), async (req, res) => {
    res.json(await admins.resetPassword(ctx, adminId(req), idParam(req)))
  })
  r.post('/admins/:id/disable', authed, perm('admins.manage'), async (req, res) => {
    res.json(await admins.setStatus(ctx, adminId(req), idParam(req), 'disabled'))
  })
  r.post('/admins/:id/enable', authed, perm('admins.manage'), async (req, res) => {
    res.json(await admins.setStatus(ctx, adminId(req), idParam(req), 'active'))
  })

  return r
}
