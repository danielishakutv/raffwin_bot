/**
 * /admin/v1 - served same-origin from the app host (Apache proxies
 * /admin/v1 to the API), so admin requests never cross origins.
 */
import express, { Router, type Request } from 'express'
import { z } from 'zod'
import {
  adjustmentBody,
  analyticsQuery,
  broadcastBody,
  bulkAdjustmentBody,
  decisionBody,
  engagementBody,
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
import type { AdminMe } from '@raffwin/shared/admin-types'
import type { AppContext } from '../context'
import { eq, inArray } from 'drizzle-orm'
import { NOTIFICATION_KINDS, raffles, users } from '../db/schema'
import { HttpError } from '../lib/http-error'
import { requestMeta } from '../http/middleware'
import { rateSettings, salesSettings } from '../services/settings'
import * as vouchers from '../services/vouchers'
import { decide, deleteRaffle, executeDirect, listApprovals, requestApproval } from './approvals'
import { appendAudit, verifyChain } from './audit'
import * as ops from './operations'
import * as tags from './tags'
import * as rules from './entry-rules'
import { analytics } from './analytics'
import { can, permissionsOf } from './permissions'
import { adminOf, auditEveryRequest, exchangeTicket, idleMinutesFor, logout, requireAdmin, requirePermission, resumeSession, type AdminChannel } from './session'
import { startWebLogin, verifyWebLogin } from './web-login'
import * as features from './features-admin'
import * as messages from './messages'
import * as admins from './admins'
import * as finance from './finance'
import * as devices from './devices'
import { deviceSignInBrowser, deviceSignInTelegram } from './devices'
import * as risk from './risk'
import * as dataReset from './data-reset'
import * as guard from './guard'
import { fetchRemoteImage, storeUpload } from '../services/media'
import { forgetRaffles } from '../lib/shared-cache'
import type { Period } from './finance'
import { checkPasswordReset, completePasswordReset } from './password-reset'
import { DEFAULT_ROLES } from '@raffwin/shared/admin-web'

const uuid = z.string().uuid()

function idParam(req: Request): string {
  const parsed = uuid.safeParse(req.params.id)
  if (!parsed.success) throw new HttpError('NOT_FOUND', 'Not found.')
  return parsed.data
}

function toMe(user: ReturnType<typeof adminOf>['user'], channel: AdminChannel, trustedDevice: boolean): AdminMe {
  return {
    id: user.id,
    name: user.name,
    telegramId: user.telegramId,
    role: user.role,
    // Built-in names until roles are read from admin_roles (roles package)
    roleName: DEFAULT_ROLES.find((r) => r.key === user.role)?.name ?? user.role,
    permissions: permissionsOf(user.role),
    channel,
    atRisk: user.riskFlaggedAt !== null,
    trustedDevice,
    email: user.email,
    emailVerified: user.email !== null && user.emailVerifiedAt !== null,
    totpEnrolled: user.totpConfirmedAt !== null,
    // The protect card and forced enrolment arrive with the admin sign-in package; nothing is shown or forced yet
    protect: { show: false, dismissals: user.totpPromptDismissals, mustEnrol: false },
  }
}

function me(req: Request): AdminMe {
  const { user, channel, deviceId } = adminOf(req)
  return toMe(user, channel, deviceId !== null)
}

export function adminRoutes(ctx: AppContext): Router {
  const r = Router()
  const authed = requireAdmin(ctx)
  const perm = (p: Parameters<typeof requirePermission>[1]) => requirePermission(ctx, p)
  const adminId = (req: Request) => adminOf(req).user.id
  const isSuper = (req: Request) => adminOf(req).user.role === 'super_admin'
  /** Super admins act at once (still recorded); everyone else queues it for a second admin */
  const askOrRun = async <A extends Parameters<typeof requestApproval>[2]>(
    req: Request,
    res: import('express').Response,
    action: A,
    payload: Parameters<typeof requestApproval<A>>[3],
    reason: string,
  ) => {
    if (isSuper(req)) res.status(200).json(await executeDirect(ctx, adminId(req), action, payload, reason))
    else res.status(202).json(await requestApproval(ctx, adminId(req), action, payload, reason))
  }

  /* Session ---------------------------------------------------------------- */

  // Every admin request, reads included, goes to the audit log
  r.use(auditEveryRequest(ctx))

  // One-time ticket from the bot's admin sign-in + this Mini App's initData -> bearer token
  r.post('/auth/ticket', async (req, res) => {
    const { admin, token, expiresAt, deviceToken } = await exchangeTicket(ctx, req)
    res.json({ token, expiresAt, idleMinutes: idleMinutesFor(ctx, admin), admin: toMe(admin, 'telegram', !!deviceToken), deviceToken: deviceToken ?? null })
  })
  // A trusted device: in Telegram one tap (device secret + initData), in a browser the device secret + password
  r.post('/auth/device/telegram', async (req, res) => {
    const { admin, token, expiresAt } = await deviceSignInTelegram(ctx, req)
    res.json({ token, expiresAt, idleMinutes: idleMinutesFor(ctx, admin), admin: toMe(admin, 'telegram', true) })
  })
  r.post('/auth/device/browser', async (req, res) => {
    const { admin, token, expiresAt } = await deviceSignInBrowser(ctx, req)
    res.json({ token, expiresAt, idleMinutes: idleMinutesFor(ctx, admin), admin: toMe(admin, 'browser', true) })
  })
  // Forgotten password: the one-time link the bot sent to the admin's bound Telegram + initData from that account
  r.post('/auth/reset/check', async (req, res) => {
    res.json(await checkPasswordReset(ctx, req))
  })
  r.post('/auth/reset', async (req, res) => {
    res.json(await completePasswordReset(ctx, req))
  })
  // Browser (desktop) sign-in: the same secrets, then a code the bot sends to the admin's bound Telegram
  r.post('/auth/web/start', async (req, res) => {
    res.json(await startWebLogin(ctx, req))
  })
  r.post('/auth/web/verify', async (req, res) => {
    const { admin, token, expiresAt, deviceToken } = await verifyWebLogin(ctx, req)
    res.json({ token, expiresAt, idleMinutes: idleMinutesFor(ctx, admin), admin: toMe(admin, 'browser', !!deviceToken), deviceToken: deviceToken ?? null })
  })
  // Reopened Mini App with a stored token: fresh initData from the bound account carries the session on
  r.post('/auth/resume', authed, async (req, res) => {
    const { expiresAt } = await resumeSession(ctx, req)
    const token = (req.get('authorization') ?? '').slice(7).trim()
    res.json({ token, expiresAt, idleMinutes: idleMinutesFor(ctx, adminOf(req).user), admin: me(req) })
  })
  r.post('/auth/logout', authed, async (req, res) => {
    await logout(ctx, req)
    res.status(204).end()
  })
  r.get('/me', authed, (req, res) => {
    res.json(me(req))
  })
  // Change your own password: the current one is required; your other sessions end
  r.post('/me/password', authed, async (req, res) => {
    await admins.changeOwnPassword(ctx, adminOf(req).user.id, adminOf(req).sessionId, admins.passwordBody.parse(req.body))
    res.json({ ok: true })
  })
  // Your trusted devices, and taking trust away from one
  r.get('/me/devices', authed, async (req, res) => {
    res.json(await devices.listDevices(ctx, adminId(req), adminOf(req).deviceId))
  })
  r.post('/me/devices/:id/revoke', authed, async (req, res) => {
    await devices.revokeDevice(ctx, adminId(req), idParam(req))
    res.json(await devices.listDevices(ctx, adminId(req), adminOf(req).deviceId))
  })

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
    if (promo && !can(adminOf(req).user.role, 'raffles.promo')) throw new HttpError('FORBIDDEN', 'Only a super admin can publish a raffle at a loss.')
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
    if (!can(adminOf(req).user.role, 'raffles.cancel.request')) throw new HttpError('FORBIDDEN', 'Your role cannot delete a raffle players have seen.')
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
    res.json({ tagIds: await tags.setUserTags(ctx, adminOf(req).user, idParam(req), body.tagIds, body.reason) })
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
    res.json(await tags.tagMembers(ctx, adminOf(req).user, idParam(req), body.action, body.players, body.reason))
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
  // Make this player an admin (super admin): bound to their Telegram account at once
  r.post('/users/:id/make-admin', authed, perm('admins.manage'), async (req, res) => {
    res.status(201).json(await admins.createFromPlayer(ctx, adminId(req), idParam(req), admins.fromPlayerBody.parse(req.body)))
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
    const role = adminOf(req).user.role
    if (!can(role, 'raffles.write') && !can(role, 'finance.write')) throw new HttpError('FORBIDDEN', 'Your role cannot mark rewards as sent.')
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

  /* Messages ---------------------------------------------------------------- */

  r.post('/broadcasts', authed, perm('messages.send'), async (req, res) => {
    res.status(201).json(await messages.createAdminBroadcast(ctx, adminOf(req).user, broadcastBody.parse(req.body)))
  })
  r.get('/broadcasts', authed, perm('messages.read'), async (_req, res) => {
    res.json(await messages.listBroadcasts(ctx))
  })
  r.post('/broadcasts/:id/cancel', authed, perm('messages.send'), async (req, res) => {
    res.json(await messages.cancelBroadcast(ctx, adminId(req), idParam(req)))
  })
  r.get('/notifications', authed, perm('messages.read'), async (req, res) => {
    const base = cursorQuery.parse(req.query)
    const kind = z.enum(NOTIFICATION_KINDS).optional().parse(req.query.kind || undefined)
    const status = z.enum(messages.NOTIFICATION_STATUSES).optional().parse(req.query.status || undefined)
    const userId = uuid.optional().parse(req.query.userId || undefined)
    res.json(await messages.listNotifications(ctx, { ...base, kind, status, userId }))
  })
  r.get('/engagement', authed, perm('messages.read'), async (_req, res) => {
    res.json(await messages.getEngagement(ctx))
  })
  r.put('/engagement', authed, perm('engagement.write'), async (req, res) => {
    res.json(await messages.putEngagement(ctx, adminId(req), engagementBody.parse(req.body)))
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
