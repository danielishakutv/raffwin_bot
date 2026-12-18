/**
 * /admin/v1 - served same-origin from the app host (Apache proxies
 * /admin/v1 to the API), so admin requests never cross origins.
 *
 * Every request first passes auditEveryRequest (one audit row per request).
 * Then the per-package router files, each mounted here on /admin/v1 without
 * a path of their own (helpers for them in ./route-helpers.ts):
 *
 *   routes-admin-auth.ts    /auth/*, /me/*                         admin package
 *   routes-admins.ts        /team*, /admins*, /users/:id/make-admin admin package
 *   routes-roles.ts         /roles*, /admins/:id/role               admin package
 *   routes-books.ts         /books/*                                admin package
 *   routes-broadcasts.ts    /broadcasts*, /notifications, /engagement   messaging package
 *   routes-integrations.ts  /integrations*                          messaging package
 *   routes-payments.ts      /payments*                              payments package
 *   routes-alerts.ts        /alerts*                                admin alerts (Overview)
 *
 * and then the routes below (raffles, players, settings, vouchers, features,
 * approvals, finance, data reset, security and audit).
 */
import express, { Router, type Request } from 'express'
import { z } from 'zod'
import {
  adjustmentBody,
  analyticsQuery,
  bulkAdjustmentBody,
  decisionBody,
  expenseBody,
  featureOverrideBody,
  featureToggleBody,
  limitsBody,
  MEDIA_MAX_BYTES,
  MEDIA_TYPES,
  mediaFetchBody,
  raffleBody,
  guardSettingsBody,
  rewardSentBody,
  rateBaseBody,
  tagBody,
  tagMembersBody,
  userTagsBody,
  audienceCountBody,
  entryRuleBody,
  openRaffleBody,
  reasonBody,
  salesOptionsBody,
  voucherBatchBody,
  voucherCodeBody,
  deletePlayerBody,
  resetBody,
} from '@raffwin/shared/admin-schemas'
import { cursorQuery } from '@raffwin/shared/schemas'
import type { AppContext } from '../context'
import { eq, inArray } from 'drizzle-orm'
import { raffles, users } from '../db/schema'
import { HttpError } from '../lib/http-error'
import { requestMeta } from '../http/middleware'
import { rateSettings, salesSettings } from '../services/settings'
import * as vouchers from '../services/vouchers'
import { decide, deleteRaffle, listApprovals } from './approvals'
import { appendAudit, verifyChain } from './audit'
import * as ops from './operations'
import * as tags from './tags'
import * as rules from './entry-rules'
import { analytics } from './analytics'
import { adminRouteKit, callerOf, idParam } from './route-helpers'
import { alertsRoutes } from './routes-alerts'
import { adminAuthRoutes } from './routes-admin-auth'
import { adminsRoutes } from './routes-admins'
import { booksRoutes } from './routes-books'
import { broadcastRoutes } from './routes-broadcasts'
import { integrationsRoutes } from './routes-integrations'
import { paymentsRoutes } from './routes-payments'
import { rolesRoutes } from './routes-roles'
import { adminOf, auditEveryRequest } from './session'
import * as features from './features-admin'
import * as finance from './finance'
import * as dataReset from './data-reset'
import * as guard from './guard'
import { fetchRemoteImage, storeUpload } from '../services/media'
import { forgetRaffles } from '../lib/shared-cache'
import type { Period } from './finance'

export function adminRoutes(ctx: AppContext): Router {
  const r = Router()
  const { authed, perm, adminId, isSuper, can, askOrRun } = adminRouteKit(ctx)

  // Every admin request, reads included, goes to the audit log
  r.use(auditEveryRequest(ctx))

  // Each package's router file (see the list at the top). Order only matters for a path two of them share.
  r.use(adminAuthRoutes(ctx))
  r.use(adminsRoutes(ctx))
  r.use(rolesRoutes(ctx))
  r.use(booksRoutes(ctx))
  r.use(broadcastRoutes(ctx))
  r.use(integrationsRoutes(ctx))
  r.use(paymentsRoutes(ctx))
  r.use(alertsRoutes(ctx))

  /* Overview --------------------------------------------------------------- */

  r.get('/analytics', authed, perm('analytics.read'), async (req, res) => {
    const { days } = analyticsQuery.parse(req.query)
    res.json(await analytics(ctx, days))
  })

  r.get('/overview', authed, perm('overview.read'), async (_req, res) => {
    res.json(await ops.overview(ctx))
  })

  // This hour's Raff rate and the base: every admin form shows naira beside Raffs. Players see the same rate.
  r.get('/rate', authed, async (_req, res) => {
    res.json(await ops.adminRate(ctx))
  })

  /* Raffles ---------------------------------------------------------------- */

  r.get('/raffles', authed, perm('raffles.read'), async (req, res) => {
    const status = z.enum(['draft', 'open', 'drawing', 'drawn', 'cancelled', 'archived']).optional().parse(req.query.status || undefined)
    res.json(await ops.listRaffles(ctx, status))
  })
  r.get('/raffles/:id', authed, perm('raffles.read'), async (req, res) => {
    res.json(await ops.getRaffle(ctx, idParam(req)))
  })
  r.post('/raffles', authed, perm('raffles.write'), async (req, res) => {
    res.status(201).json(await ops.createRaffle(ctx, adminId(req), raffleBody.parse(req.body)))
  })
  r.put('/raffles/:id', authed, perm('raffles.write'), async (req, res) => {
    res.json(await ops.updateRaffle(ctx, adminId(req), idParam(req), raffleBody.parse(req.body), isSuper(req)))
    forgetRaffles(ctx.cache)
  })
  // A raffle photo, sent as the raw image (the app shrinks it first). Returns the path to put in imageUrl.
  r.post(
    '/media',
    authed,
    perm('raffles.write'),
    express.raw({ type: [...MEDIA_TYPES], limit: MEDIA_MAX_BYTES }),
    async (req, res) => {
      res.status(201).json(await storeUpload(ctx, adminId(req), req.body))
    },
  )
  // Import from a link: the API downloads the original (guarded against private addresses) and hands it
  // back for the app to shrink under 500 KB and upload, so no external image ever reaches players
  r.post('/media/fetch', authed, perm('raffles.write'), async (req, res) => {
    const { url } = mediaFetchBody.parse(req.body)
    const image = await fetchRemoteImage(url)
    res.set({ 'Content-Type': image.mime, 'Content-Length': String(image.bytes.length), 'Content-Security-Policy': "default-src 'none'; sandbox" })
    res.end(image.bytes)
  })
  // "Run again": a new draft copied from any raffle; the original stays as it is
  r.post('/raffles/:id/copy', authed, perm('raffles.write'), async (req, res) => {
    res.status(201).json(await ops.copyRaffle(ctx, adminId(req), idParam(req)))
  })
  r.post('/raffles/:id/open', authed, perm('raffles.write'), async (req, res) => {
    const { promo } = openRaffleBody.parse(req.body ?? {})
    if (promo && !can(req, 'raffles.promo')) throw new HttpError('FORBIDDEN', 'Only a super admin can publish a raffle at a loss.')
    res.json(await ops.openRaffle(ctx, adminId(req), idParam(req), promo))
    forgetRaffles(ctx.cache)
  })
  // A promotion: draw the prizes at the deadline whatever sells; the loss is recorded as marketing cost
  r.post('/raffles/:id/draw-anyway', authed, perm('raffles.promo'), async (req, res) => {
    const { reason } = reasonBody.parse(req.body)
    res.json(await ops.drawAnyway(ctx, adminId(req), idParam(req), reason))
    forgetRaffles(ctx.cache)
  })
  // Back to draft (hidden from players); only while nobody has entered
  r.post('/raffles/:id/unpublish', authed, perm('raffles.write'), async (req, res) => {
    const { reason } = reasonBody.parse(req.body)
    res.json(await ops.unpublishRaffle(ctx, adminId(req), idParam(req), reason))
    forgetRaffles(ctx.cache)
  })
  r.post('/raffles/:id/cancel', authed, perm('raffles.cancel.request'), async (req, res) => {
    const { reason } = reasonBody.parse(req.body)
    const id = idParam(req)
    const [raffle] = await ctx.db.select().from(raffles).where(eq(raffles.id, id))
    if (!raffle) throw new HttpError('NOT_FOUND', 'No such raffle.')
    if (raffle.status === 'drawn' || raffle.status === 'cancelled') {
      throw new HttpError('INVALID_INPUT', `This raffle is already ${raffle.status}.`)
    }
    if (raffle.deletedAt) throw new HttpError('INVALID_INPUT', 'This raffle has been deleted.')
    await askOrRun(req, res, 'raffle_cancel', { raffleId: id, prizeName: raffle.prizeName, entriesCount: raffle.entriesCount }, reason)
    forgetRaffles(ctx.cache)
  })
  /**
   * Delete: gone from the admin list and from the Mini App for every player,
   * while every row behind it stays in the database. A draft (nothing sold,
   * never seen) goes at once for anyone who can write raffles; anything
   * players have seen is a second admin's decision unless a super admin does
   * it, and an open raffle is refunded in full first.
   */
  r.post('/raffles/:id/delete', authed, perm('raffles.write'), async (req, res) => {
    const { reason } = reasonBody.parse(req.body)
    const id = idParam(req)
    const [raffle] = await ctx.db.select().from(raffles).where(eq(raffles.id, id))
    if (!raffle) throw new HttpError('NOT_FOUND', 'No such raffle.')
    if (raffle.deletedAt) throw new HttpError('INVALID_INPUT', 'This raffle is already deleted.')
    if (raffle.status === 'draft') {
      await ctx.db.transaction(async (tx) => {
        const result = await deleteRaffle(tx, id, adminId(req), new Date(ctx.now()))
        await appendAudit(tx, { adminId: adminId(req), action: 'raffle.delete', targetType: 'raffle', targetId: id, after: { reason, ...result } })
      })
      res.json(await ops.getRaffle(ctx, id))
      return
    }
    if (!can(req, 'raffles.cancel.request')) throw new HttpError('FORBIDDEN', 'Your role cannot delete a raffle players have seen.')
    await askOrRun(req, res, 'raffle_delete', { raffleId: id, prizeName: raffle.prizeName, status: raffle.status, entriesCount: raffle.entriesCount }, reason)
    forgetRaffles(ctx.cache)
  })
  // Archive: a drawn or cancelled raffle leaves the Mini App but stays here under Archived
  r.post('/raffles/:id/archive', authed, perm('raffles.write'), async (req, res) => {
    const { reason } = reasonBody.parse(req.body)
    res.json(await ops.setArchived(ctx, adminId(req), idParam(req), true, reason))
    forgetRaffles(ctx.cache)
  })
  r.post('/raffles/:id/unarchive', authed, perm('raffles.write'), async (req, res) => {
    const { reason } = reasonBody.parse(req.body)
    res.json(await ops.setArchived(ctx, adminId(req), idParam(req), false, reason))
    forgetRaffles(ctx.cache)
  })

  /* Users ------------------------------------------------------------------ */

  r.get('/users', authed, perm('users.read'), async (req, res) => {
    const q = z.string().max(100).default('').parse(req.query.q ?? '')
    const filter = z.enum(ops.USER_FILTERS).optional().parse(req.query.filter || undefined)
    const tag = z.string().uuid().optional().parse(req.query.tag || undefined)
    res.json(await ops.searchUsers(ctx, q, filter, tag))
  })
  r.get('/users/:id', authed, perm('users.read'), async (req, res) => {
    res.json(await ops.userDetail(ctx, idParam(req)))
  })
  r.put('/users/:id/tags', authed, perm('users.tag'), async (req, res) => {
    const body = userTagsBody.parse(req.body)
    res.json({ tagIds: await tags.setUserTags(ctx, { ...adminOf(req).user, ...callerOf(req) }, idParam(req), body.tagIds, body.reason) })
  })

  /* Player tags ------------------------------------------------------------ */

  r.get('/tags', authed, perm('users.read'), async (_req, res) => {
    res.json(await tags.listTags(ctx))
  })
  r.post('/tags', authed, perm('tags.manage'), async (req, res) => {
    res.status(201).json(await tags.createTag(ctx, adminId(req), tagBody.parse(req.body)))
  })
  r.put('/tags/:id', authed, perm('tags.manage'), async (req, res) => {
    res.json(await tags.updateTag(ctx, adminId(req), idParam(req), tagBody.parse(req.body)))
  })
  r.post('/tags/:id/players', authed, perm('users.tag'), async (req, res) => {
    const body = tagMembersBody.parse(req.body)
    res.json(await tags.tagMembers(ctx, { ...adminOf(req).user, ...callerOf(req) }, idParam(req), body.action, body.players, body.reason))
  })
  // Who a raffle's "Who can enter" reaches, for the editor
  r.post('/tags/audience-count', authed, perm('raffles.read'), async (req, res) => {
    const body = audienceCountBody.parse(req.body)
    res.json(await tags.audienceCount(ctx, body.include, body.exclude, body.rules))
  })

  /* Entry rules ------------------------------------------------------------ */

  r.get('/entry-rules', authed, perm('raffles.read'), async (_req, res) => {
    res.json(await rules.listRules(ctx))
  })
  r.post('/entry-rules', authed, perm('raffles.write'), async (req, res) => {
    res.status(201).json(await rules.createRule(ctx, adminId(req), entryRuleBody.parse(req.body)))
  })
  r.put('/entry-rules/:id', authed, perm('raffles.write'), async (req, res) => {
    res.json(await rules.updateRule(ctx, adminId(req), idParam(req), entryRuleBody.parse(req.body), isSuper(req)))
    // Raffles using it show players the new conditions on their next poll
    forgetRaffles(ctx.cache)
  })

  r.post('/users/:id/suspend', authed, perm('users.suspend'), async (req, res) => {
    const { reason } = reasonBody.parse(req.body)
    res.json(await ops.setUserStatus(ctx, adminId(req), idParam(req), 'suspended', reason))
  })
  r.post('/users/:id/reinstate', authed, perm('users.suspend'), async (req, res) => {
    const { reason } = reasonBody.parse(req.body)
    res.json(await ops.setUserStatus(ctx, adminId(req), idParam(req), 'active', reason))
  })
  r.post('/users/:id/referrer', authed, perm('users.referrer.assign'), async (req, res) => {
    const body = reasonBody.extend({ referrer: z.string().trim().min(2).max(40) }).parse(req.body)
    res.json(await ops.assignReferrer(ctx, adminId(req), idParam(req), body))
  })
  r.post('/users/:id/adjust', authed, perm('users.adjust.request'), async (req, res) => {
    const body = adjustmentBody.parse(req.body)
    const id = idParam(req)
    const [u] = await ctx.db.select({ username: users.username }).from(users).where(eq(users.id, id))
    if (!u) throw new HttpError('NOT_FOUND', 'No such user.')
    await askOrRun(req, res, 'balance_adjustment', { userId: id, username: u.username, raffs: body.raffs }, body.reason)
  })
  // The same amount for many players at once: one approval, applied to all of them or none
  r.post('/users/bulk-adjust', authed, perm('users.adjust.request'), async (req, res) => {
    const body = bulkAdjustmentBody.parse(req.body)
    const found = await ctx.db.select({ id: users.id, username: users.username }).from(users).where(inArray(users.id, body.userIds))
    if (found.length !== body.userIds.length) {
      throw new HttpError('NOT_FOUND', `${body.userIds.length - found.length} of the selected players do not exist. Refresh and select again.`)
    }
    const byId = new Map(found.map((u) => [u.id, u.username]))
    const list = body.userIds.map((id) => ({ userId: id, username: byId.get(id) ?? null }))
    await askOrRun(req, res, 'balance_adjustment_bulk', { users: list, raffs: body.raffs }, body.reason)
  })
  // Delete a player for good (super admin): a backup first, then every row that is theirs; logs stay
  r.post('/users/:id/delete', authed, perm('users.delete'), async (req, res) => {
    const body = deletePlayerBody.parse(req.body)
    res.json(await dataReset.deletePlayer(ctx, adminId(req), idParam(req), body, requestMeta(ctx, req).ipHash))
  })

  /* Settings --------------------------------------------------------------- */

  r.get('/settings', authed, perm('settings.read'), async (_req, res) => {
    res.json(await ops.getSettingsView(ctx))
  })
  // The money guard: everyone who reads raffles sees what it works with; super admins change it
  r.get('/guard', authed, perm('raffles.read'), async (_req, res) => {
    res.json(await guard.getGuard(ctx))
  })
  r.put('/guard', authed, perm('settings.limits.write'), async (req, res) => {
    res.json(await guard.putGuard(ctx, adminId(req), guardSettingsBody.parse(req.body)))
  })
  // Consolation airtime and data to send by hand
  r.get('/rewards/pending', authed, perm('raffles.read'), async (_req, res) => {
    res.json(await guard.pendingRewards(ctx))
  })
  r.post('/rewards/:id/sent', authed, async (req, res) => {
    if (!can(req, 'raffles.write') && !can(req, 'finance.write')) throw new HttpError('FORBIDDEN', 'Your role cannot mark rewards as sent.')
    res.json(await guard.markRewardSent(ctx, adminId(req), idParam(req), rewardSentBody.parse(req.body)))
  })
  r.put('/settings/limits', authed, perm('settings.limits.write'), async (req, res) => {
    res.json(await ops.putLimits(ctx, adminId(req), limitsBody.parse(req.body)))
  })
  r.post('/settings/rate-base', authed, perm('settings.rate.request'), async (req, res) => {
    const body = rateBaseBody.parse(req.body)
    const rate = { nairaPerRaffKobo: Math.round(body.nairaPerRaff * 100), moveMinPct: body.moveMinPct, moveMaxPct: body.moveMaxPct }
    await askOrRun(req, res, 'rate_base_change', { rate, previous: await rateSettings(ctx.db) }, body.reason)
  })
  r.post('/settings/sales', authed, perm('settings.rate.request'), async (req, res) => {
    const body = salesOptionsBody.parse(req.body)
    const sales = { packages: body.packages, minNaira: body.minNaira, maxNaira: body.maxNaira }
    await askOrRun(req, res, 'sales_options_change', { sales, previous: await salesSettings(ctx.db) }, body.reason)
  })

  /* Vouchers --------------------------------------------------------------- */
  // Codes travel in POST bodies only: the audit log records routes and params, never bodies

  r.get('/vouchers/batches', authed, perm('vouchers.read'), async (_req, res) => {
    res.json(await vouchers.listBatches(ctx))
  })
  r.post('/vouchers/batches', authed, perm('vouchers.write'), async (req, res) => {
    const { reason, ...batch } = voucherBatchBody.parse(req.body)
    if (batch.expiresAt && Date.parse(batch.expiresAt) <= ctx.now()) throw new HttpError('INVALID_INPUT', 'The expiry is in the past.')
    await askOrRun(req, res, 'voucher_batch_create', batch, reason)
  })
  r.post('/vouchers/batches/:id/issue', authed, perm('vouchers.write'), async (req, res) => {
    res.json(await vouchers.issueCodes(ctx, idParam(req), adminId(req)))
  })
  r.post('/vouchers/batches/:id/void', authed, perm('vouchers.write'), async (req, res) => {
    const { reason } = reasonBody.parse(req.body)
    res.json(await vouchers.voidBatch(ctx, idParam(req), adminId(req), reason))
  })
  r.post('/vouchers/lookup', authed, perm('vouchers.read'), async (req, res) => {
    res.json(await vouchers.lookupCode(ctx, voucherCodeBody.parse(req.body).code))
  })
  r.post('/vouchers/void-code', authed, perm('vouchers.write'), async (req, res) => {
    res.json(await vouchers.voidCode(ctx, voucherCodeBody.parse(req.body).code, adminId(req)))
  })

  /* Features --------------------------------------------------------------- */

  r.get('/features', authed, perm('features.read'), async (_req, res) => {
    res.json(await features.listFeatures(ctx))
  })
  r.put('/features/:key', authed, perm('features.manage'), async (req, res) => {
    res.json(await features.toggleFeature(ctx, adminId(req), features.featureKeyParam(req.params.key), featureToggleBody.parse(req.body)))
  })
  r.get('/features/:key/overrides', authed, perm('features.read'), async (req, res) => {
    res.json(await features.listOverrides(ctx, features.featureKeyParam(req.params.key)))
  })
  r.post('/features/:key/overrides', authed, perm('features.manage'), async (req, res) => {
    const key = features.featureKeyParam(req.params.key)
    res.status(201).json(await features.addOverride(ctx, adminId(req), key, featureOverrideBody.parse(req.body)))
  })
  r.post('/features/overrides/:id/clear', authed, perm('features.manage'), async (req, res) => {
    const { reason } = reasonBody.parse(req.body)
    await features.removeOverride(ctx, adminId(req), idParam(req), reason)
    res.status(204).end()
  })

  /* Approvals -------------------------------------------------------------- */

  r.get('/approvals', authed, perm('approvals.read'), async (req, res) => {
    const status = z.enum(['pending', 'approved', 'rejected', 'failed']).optional().parse(req.query.status || undefined)
    res.json(await listApprovals(ctx, { status }))
  })
  // Who may decide is checked per request (decide): approvals.decide, or any other admin for an at-risk request
  r.post('/approvals/:id/approve', authed, async (req, res) => {
    const { note } = decisionBody.parse(req.body ?? {})
    res.json(await decide(ctx, adminId(req), idParam(req), 'approve', note))
    // An approved cancellation changes what players see
    forgetRaffles(ctx.cache)
  })
  r.post('/approvals/:id/reject', authed, async (req, res) => {
    const { note } = decisionBody.parse(req.body ?? {})
    res.json(await decide(ctx, adminId(req), idParam(req), 'reject', note))
  })

  /* Finance (super_admin and finance) --------------------------------------- */

  const periodOf = (req: Request): Period => {
    const q = z
      .object({ from: z.string().datetime({ offset: true }).optional(), to: z.string().datetime({ offset: true }).optional() })
      .parse({ from: req.query.from || undefined, to: req.query.to || undefined })
    return { from: q.from ? new Date(q.from) : null, to: q.to ? new Date(q.to) : null }
  }
  r.get('/finance', authed, perm('finance.read'), async (req, res) => {
    res.json(await finance.report(ctx, periodOf(req)))
  })
  r.get('/finance/expenses', authed, perm('finance.read'), async (req, res) => {
    res.json(await finance.listExpenses(ctx, periodOf(req)))
  })
  r.post('/finance/expenses', authed, perm('finance.write'), async (req, res) => {
    res.status(201).json(await finance.addExpense(ctx, adminId(req), expenseBody.parse(req.body)))
  })
  r.post('/finance/expenses/:id/void', authed, perm('finance.write'), async (req, res) => {
    const { reason } = reasonBody.parse(req.body)
    res.json(await finance.voidExpense(ctx, adminId(req), idParam(req), reason))
  })

  /* Data reset (super_admin) ------------------------------------------------ */

  r.get('/system/reset', authed, perm('system.reset'), async (_req, res) => {
    res.json(await dataReset.resetPreview(ctx))
  })
  r.post('/system/reset', authed, perm('system.reset'), async (req, res) => {
    res.json(await dataReset.resetData(ctx, adminId(req), resetBody.parse(req.body), requestMeta(ctx, req).ipHash))
  })

  /* Security and audit ----------------------------------------------------- */

  r.get('/security-events', authed, perm('security.read'), async (req, res) => {
    const base = cursorQuery.parse(req.query)
    const severity = z.enum(['low', 'medium', 'high', 'critical']).optional().parse(req.query.severity || undefined)
    const category = z.string().max(20).optional().parse(req.query.category || undefined)
    res.json(await ops.listSecurityEvents(ctx, { ...base, severity, category }))
  })
  r.get('/audit-log', authed, perm('audit.read'), async (req, res) => {
    res.json(await ops.listAudit(ctx, cursorQuery.parse(req.query)))
  })
  r.get('/audit-log/verify', authed, perm('audit.read'), async (req, res) => {
    const result = await verifyChain(ctx.db)
    if (!result.ok) {
      ctx.log.error({ result, requestId: requestMeta(ctx, req).requestId }, 'audit chain broken')
    }
    res.json(result)
  })

  return r
}
