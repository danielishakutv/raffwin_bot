/**
 * Admin reads and direct writes. Anything that moves money or changes the
 * rate goes through approvals.ts instead; everything here is audit-logged.
 */
import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, gt, gte, ilike, inArray, isNotNull, isNull, lt, or, sql, type SQL } from 'drizzle-orm'
import type { RaffleBody, LimitsBody } from '@raffwin/shared/admin-schemas'
import { CLAIM_LINK_DAYS, audienceOf, evaluateGuard, imagesOf, type GuardParams } from '@raffwin/shared'
import { PLAYER_FILTERS, type ClaimLinkResult } from '@raffwin/shared/admin-web'
import type {
  AdminAuditRow,
  AdminOverview,
  AdminRaffle,
  AdminRate,
  AdminReward,
  AdminSecurityEvent,
  AdminSettings,
  AdminUserDetail,
  AdminUserSummary,
} from '@raffwin/shared/admin-types'
import type { Page } from '@raffwin/shared'
import type { AppContext, RequestMeta } from '../context'
import type { Db } from '../db/client'
import {
  accountClaimTokens,
  adminUsers,
  approvals,
  auditLog,
  comebackOffers,
  consolationRewards,
  dailyCheckins,
  deliveryPoints,
  entries,
  ledger,
  notifications,
  rafflePrizes,
  raffles,
  referralEarnings,
  securityEvents,
  sessions,
  users,
  userTags,
  type RaffleRow,
  type UserRow,
} from '../db/schema'
import { newLinkToken, sha256Hex } from '../lib/crypto'
import { HttpError } from '../lib/http-error'
import { newDrawSeed } from '../services/draw'
import { stopDrawReminders } from '../services/draw-reminders'
import { currentQuote } from '../services/rates'
import { guardParams, lockPlan, planCheck } from '../services/guard'
import { unknownTags } from '../services/tags'
import { unknownRules } from '../services/entry-rules'
import { getAllSettings, getSetting, putSetting, type SalesSettings } from '../services/settings'
import { appendAudit } from './audit'
import { recordSecurityEvent } from '../lib/security-events'
import { userFeatures } from './features-admin'
import { announceRaffleOpened, cancelBroadcastsFor, outboxTotals, toAdminNotification } from './messages'
import { toCsv } from './books'
import { identify, lookupSql } from './tags'

/* Raffles -------------------------------------------------------------------- */

async function toAdminRaffles(ctx: AppContext, rows: RaffleRow[]): Promise<AdminRaffle[]> {
  if (rows.length === 0) return []
  const prizes = await ctx.db
    .select({ p: rafflePrizes, winner: users.username, winnerPhone: users.phone })
    .from(rafflePrizes)
    .leftJoin(users, eq(users.id, rafflePrizes.winnerUserId))
    .where(inArray(rafflePrizes.raffleId, rows.map((r) => r.id)))
    .orderBy(asc(rafflePrizes.position))
  // Names of the raffles these were copied from ("Run again")
  const sourceIds = [...new Set(rows.map((r) => r.copiedFromRaffleId).filter((x): x is string => !!x))]
  const sources = new Map(
    sourceIds.length
      ? (await ctx.db.select({ id: raffles.id, prizeName: raffles.prizeName }).from(raffles).where(inArray(raffles.id, sourceIds))).map((s) => [s.id, s.prizeName])
      : [],
  )
  // Who archived the archived ones
  const archiverIds = [...new Set(rows.map((r) => r.archivedByAdminId).filter((x): x is string => !!x))]
  const archivers = new Map(
    archiverIds.length ? (await ctx.db.select({ id: adminUsers.id, name: adminUsers.name }).from(adminUsers).where(inArray(adminUsers.id, archiverIds))).map((a) => [a.id, a.name]) : [],
  )
  // Drafts show what the guard would say on today's settings
  const params = rows.some((r) => r.status === 'draft') ? await guardParams(ctx.db, ctx.now()) : null
  const rewards = await rewardsFor(ctx, rows.filter((r) => r.outcome?.type === 'consolation').map((r) => r.id))
  return rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    status: r.status,
    prizeName: r.prizeName,
    model: r.model,
    category: r.category,
    kind: r.kind,
    hue: r.hue,
    imageUrl: r.imageUrl,
    imageStyle: r.imageStyle ?? null,
    images: imagesOf(r),
    audience: audienceOf(r.audience),
    marketPriceNaira: r.marketPriceNaira,
    entryPriceRaffs: r.entryPriceRaffs,
    entriesTarget: r.entriesTarget,
    entriesCount: r.entriesCount,
    raffsCollected: r.entriesCount * r.entryPriceRaffs,
    deadline: r.deadline.toISOString(),
    description: r.description,
    rules: r.rules,
    prizes: prizes
      .filter((x) => x.p.raffleId === r.id)
      .map((x) => ({
        position: x.p.position,
        prizeItem: x.p.prizeItem,
        prizeType: x.p.prizeType,
        raffsValue: x.p.raffsValue,
        costNaira: x.p.costNaira,
        winnerUsername: x.winner,
        // To reach the winner about delivery
        winnerPhone: x.winnerPhone,
        winnerTicket: x.p.winnerTicket,
      })),
    seedCommitment: r.seedCommitment,
    copiedFrom: r.copiedFromRaffleId ? { id: r.copiedFromRaffleId, prizeName: sources.get(r.copiedFromRaffleId) ?? '' } : null,
    openedAt: r.openedAt?.toISOString() ?? null,
    drawnAt: r.drawnAt?.toISOString() ?? null,
    cancelledAt: r.cancelledAt?.toISOString() ?? null,
    deletedAt: r.deletedAt?.toISOString() ?? null,
    archivedAt: r.archivedAt?.toISOString() ?? null,
    archivedBy: r.archivedAt ? (archivers.get(r.archivedByAdminId ?? '') ?? 'an admin') : null,
    createdAt: r.createdAt.toISOString(),
    mode: r.mode,
    threshold: r.threshold,
    fallback: r.fallback,
    deliveryNaira: r.deliveryNaira,
    plan: r.plan ?? null,
    outcome: r.outcome ?? null,
    check: params && r.status === 'draft' ? draftCheck(params, r, prizes.filter((x) => x.p.raffleId === r.id).map((x) => x.p)) : null,
    rewards: rewards.filter((x) => x.raffleId === r.id),
  }))
}

function draftCheck(params: GuardParams, r: RaffleRow, prizes: (typeof rafflePrizes.$inferSelect)[]): AdminRaffle['check'] {
  const req = {
    mode: r.mode === 'sell_out' ? ('sell_out' as const) : ('dated' as const),
    fallback: r.fallback,
    threshold: r.mode === 'dated' ? r.threshold : null,
    entriesTarget: r.entriesTarget,
    entryPriceRaffs: r.entryPriceRaffs,
    deliveryNaira: r.deliveryNaira,
    prizes,
  }
  const result = evaluateGuard(params, req)
  return { result, ...planCheck(params, req, result) }
}

/** Consolation rewards, newest first; for some raffles, or every one still to send */
export async function rewardsFor(ctx: AppContext, raffleIds: string[] | 'pending'): Promise<AdminReward[]> {
  if (Array.isArray(raffleIds) && raffleIds.length === 0) return []
  const rows = await ctx.db
    .select({ c: consolationRewards, raffleName: raffles.prizeName, username: users.username, by: adminUsers.name })
    .from(consolationRewards)
    .innerJoin(raffles, eq(raffles.id, consolationRewards.raffleId))
    .leftJoin(users, eq(users.id, consolationRewards.userId))
    .leftJoin(adminUsers, eq(adminUsers.id, consolationRewards.sentByAdminId))
    .where(raffleIds === 'pending' ? eq(consolationRewards.status, 'pending') : inArray(consolationRewards.raffleId, raffleIds))
    .orderBy(desc(consolationRewards.createdAt), asc(consolationRewards.position))
    .limit(500)
  return rows.map(({ c, raffleName, username, by }) => ({
    id: c.id,
    raffleId: c.raffleId,
    raffleName,
    position: c.position,
    ticket: c.ticket,
    username,
    phone: c.phone,
    kind: c.kind,
    amountNaira: c.amountNaira,
    raffs: c.raffs,
    status: c.status,
    network: c.network,
    sentReference: c.sentReference,
    sentNote: c.sentNote,
    sentBy: by,
    sentAt: c.sentAt?.toISOString() ?? null,
    createdAt: c.createdAt.toISOString(),
  }))
}

/**
 * The admin raffle list. Deleted raffles are never in it. Without 'archived':
 * every raffle not archived (optionally one status); with it, only the
 * archived ones, most recently archived first.
 */
export async function listRaffles(ctx: AppContext, status?: RaffleRow['status'] | 'archived'): Promise<AdminRaffle[]> {
  const rows =
    status === 'archived'
      ? await ctx.db.select().from(raffles).where(and(isNull(raffles.deletedAt), isNotNull(raffles.archivedAt))).orderBy(desc(raffles.archivedAt)).limit(500)
      : await ctx.db
          .select()
          .from(raffles)
          .where(and(isNull(raffles.deletedAt), isNull(raffles.archivedAt), status ? eq(raffles.status, status) : undefined))
          .orderBy(desc(raffles.createdAt))
          .limit(500)
  return toAdminRaffles(ctx, rows)
}

/** A deleted raffle can no longer be edited, published or cancelled */
function refuseDeleted(row: RaffleRow): void {
  if (row.deletedAt) throw new HttpError('INVALID_INPUT', 'This raffle has been deleted.')
}

/**
 * Archive: a drawn or cancelled raffle leaves the Mini App for every player
 * (entrants and winners included) and moves to Archived in the admin.
 * Unarchive puts it back exactly as it was. Nothing about money changes.
 */
export async function setArchived(ctx: AppContext, adminId: string, id: string, archive: boolean, reason: string): Promise<AdminRaffle> {
  await ctx.db.transaction(async (tx) => {
    const [row] = await tx.select().from(raffles).where(eq(raffles.id, id)).for('update')
    if (!row || row.deletedAt) throw new HttpError('NOT_FOUND', 'No such raffle.')
    if (archive) {
      if (row.archivedAt) throw new HttpError('INVALID_INPUT', 'This raffle is already archived.')
      if (row.status !== 'drawn' && row.status !== 'cancelled') {
        throw new HttpError('INVALID_INPUT', `Only a drawn or cancelled raffle can be archived; this one is ${row.status}.`)
      }
    } else if (!row.archivedAt) throw new HttpError('INVALID_INPUT', 'This raffle is not archived.')
    await tx
      .update(raffles)
      .set(archive ? { archivedAt: new Date(ctx.now()), archivedByAdminId: adminId, updatedAt: sql`now()` } : { archivedAt: null, archivedByAdminId: null, updatedAt: sql`now()` })
      .where(eq(raffles.id, id))
    await appendAudit(tx, {
      adminId,
      action: archive ? 'raffle.archive' : 'raffle.unarchive',
      targetType: 'raffle',
      targetId: id,
      before: { archivedAt: row.archivedAt?.toISOString() ?? null, archivedByAdminId: row.archivedByAdminId },
      after: { status: row.status, reason },
    })
  })
  return getRaffle(ctx, id)
}

function rateOf(quote: Awaited<ReturnType<typeof currentQuote>>, baseSettingNaira: number): AdminRate {
  return {
    nairaPerRaff: quote.nairaPerRaffKobo / 100,
    // Quotes from before the naira base have none; the setting is the base they will move from next
    baseNairaPerRaff: (quote.baseNairaPerRaffKobo ?? baseSettingNaira * 100) / 100,
    movePct: Math.round(quote.moveMicro / 100) / 100,
    expiresAt: quote.expiresAt.toISOString(),
  }
}

/** This hour's rate and the base, for naira and Raffs shown side by side on every admin form */
export async function adminRate(ctx: AppContext): Promise<AdminRate> {
  const quote = await currentQuote(ctx.db, ctx.now())
  return rateOf(quote, (await getSetting(ctx.db, 'rate.base_naira_per_raff_kobo')) / 100)
}

export async function getRaffle(ctx: AppContext, id: string): Promise<AdminRaffle> {
  const [row] = await ctx.db.select().from(raffles).where(eq(raffles.id, id))
  if (!row) throw new HttpError('NOT_FOUND', 'No such raffle.')
  return (await toAdminRaffles(ctx, [row]))[0] as AdminRaffle
}

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40)
  return `${base || 'raffle'}-${randomUUID().slice(0, 6)}`
}

/** The photo set and its cover, from either the set or (older clients) the single photo */
function photoFields(body: RaffleBody) {
  const images = imagesOf(body)
  return { images, imageUrl: images[0]?.url ?? null, imageStyle: images[0]?.style ?? null }
}

/** Every tag and entry rule a raffle names must exist: a typo must not quietly open it to everyone */
async function checkAudience(db: Pick<AppContext['db'], 'select' | 'execute'>, body: RaffleBody): Promise<void> {
  const missing = await unknownTags(db, body.audience)
  if (missing.length) throw new HttpError('INVALID_INPUT', 'A tag in "Who can enter" no longer exists. Choose the tags again.', { audience: 'Unknown tag' })
  if ((await unknownRules(db, body.audience.rules, 'entry')).length) {
    throw new HttpError('INVALID_INPUT', 'An entry rule in "Who can enter" no longer exists. Choose the rules again.', { audience: 'Unknown rule' })
  }
  if ((await unknownRules(db, body.audience.winRules, 'win')).length) {
    throw new HttpError('INVALID_INPUT', 'A winner rule in "Who can win" no longer exists. Choose the rules again.', { audience: 'Unknown rule' })
  }
}

/** Tag ids per player, for the players list and detail */
async function tagsByUser(ctx: AppContext, ids: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>()
  if (!ids.length) return map
  const rows = await ctx.db.select({ u: userTags.userId, t: userTags.tagId }).from(userTags).where(inArray(userTags.userId, ids))
  for (const r of rows) map.set(r.u, [...(map.get(r.u) ?? []), r.t])
  return map
}

export async function createRaffle(ctx: AppContext, adminId: string | null, body: RaffleBody): Promise<AdminRaffle> {
  await checkAudience(ctx.db, body)
  const id = await ctx.db.transaction(async (tx) => {
    const { prizes, deadline, ...fields } = body
    const [row] = await tx
      .insert(raffles)
      .values({ ...fields, ...photoFields(body), threshold: body.mode === 'dated' ? body.threshold : null, deadline: new Date(deadline), slug: slugify(body.prizeName), createdByAdminId: adminId })
      .returning()
    if (!row) throw new Error('raffle insert returned no row')
    await tx.insert(rafflePrizes).values(prizes.map((p) => ({ ...p, raffleId: row.id })))
    await appendAudit(tx, { adminId, action: 'raffle.create', targetType: 'raffle', targetId: row.id, after: body })
    return row.id
  })
  return getRaffle(ctx, id)
}

/**
 * "Run again": a new draft with everything players see copied from another
 * raffle (any status), its prizes without winners, no entries, a fresh seed at
 * publishing, and a deadline as far ahead as the original ran (1 to 30 days,
 * on the hour). The original is not touched. Edit the draft, then publish it.
 */
export async function copyRaffle(ctx: AppContext, adminId: string | null, sourceId: string): Promise<AdminRaffle> {
  const id = await ctx.db.transaction(async (tx) => {
    const [src] = await tx.select().from(raffles).where(eq(raffles.id, sourceId))
    if (!src) throw new HttpError('NOT_FOUND', 'No such raffle.')
    const prizes = await tx.select().from(rafflePrizes).where(eq(rafflePrizes.raffleId, sourceId)).orderBy(asc(rafflePrizes.position))
    const ran = src.deadline.getTime() - (src.openedAt ?? src.createdAt).getTime()
    const span = Math.min(30 * 86_400_000, Math.max(86_400_000, ran))
    const deadline = new Date(Math.ceil((ctx.now() + span) / 3_600_000) * 3_600_000)
    const [row] = await tx
      .insert(raffles)
      .values({
        slug: slugify(src.prizeName),
        prizeName: src.prizeName,
        model: src.model,
        category: src.category,
        kind: src.kind,
        hue: src.hue,
        imageUrl: src.imageUrl,
        imageStyle: src.imageStyle,
        images: src.images,
        audience: src.audience,
        marketPriceNaira: src.marketPriceNaira,
        entryPriceRaffs: src.entryPriceRaffs,
        entriesTarget: src.entriesTarget,
        deadline,
        description: src.description,
        rules: src.rules,
        createdByAdminId: adminId,
        copiedFromRaffleId: src.id,
        // A copy is always guarded; a classic original becomes "draw on a date"
        mode: src.mode === 'classic' ? 'dated' : src.mode,
        threshold: src.mode === 'dated' ? src.threshold : null,
        fallback: src.fallback,
        deliveryNaira: src.deliveryNaira,
      })
      .returning({ id: raffles.id })
    if (!row) throw new Error('raffle insert returned no row')
    if (prizes.length) {
      await tx.insert(rafflePrizes).values(
        prizes.map((p) => ({ raffleId: row.id, position: p.position, prizeItem: p.prizeItem, prizeType: p.prizeType, raffsValue: p.raffsValue, costNaira: p.costNaira })),
      )
    }
    await appendAudit(tx, { adminId, action: 'raffle.copy', targetType: 'raffle', targetId: row.id, after: { copiedFrom: src.id, sourceStatus: src.status, deadline } })
    return row.id
  })
  return getRaffle(ctx, id)
}

/**
 * Drafts: anyone with raffles.write. Open raffles: super admins only, and the
 * stock can never drop below what is already sold, nor the deadline into the
 * past. Drawn and cancelled raffles are history and cannot change.
 */
export async function updateRaffle(
  ctx: AppContext,
  adminId: string,
  id: string,
  body: RaffleBody,
  superAdmin = false,
): Promise<AdminRaffle> {
  await checkAudience(ctx.db, body)
  await ctx.db.transaction(async (tx) => {
    const [row] = await tx.select().from(raffles).where(eq(raffles.id, id)).for('update')
    if (!row) throw new HttpError('NOT_FOUND', 'No such raffle.')
    refuseDeleted(row)
    if (row.status === 'open') {
      if (!superAdmin) throw new HttpError('FORBIDDEN', 'Only a super admin can change a raffle that is open for entries.')
      // Past its deadline the draw owns it (services/draw.ts runs within seconds)
      if (row.deadline.getTime() <= ctx.now()) {
        throw new HttpError('INVALID_INPUT', 'Entries for this raffle have closed and the draw is running. It can no longer be changed.')
      }
      if (body.entriesTarget < row.entriesCount) {
        throw new HttpError('INVALID_INPUT', `${row.entriesCount} entries are already sold; the total cannot be lower.`, {
          entriesTarget: `At least ${row.entriesCount}`,
        })
      }
      if (new Date(body.deadline).getTime() <= ctx.now()) {
        throw new HttpError('INVALID_INPUT', 'An open raffle needs a deadline in the future.', { deadline: 'In the past' })
      }
    } else if (row.status !== 'draft') {
      throw new HttpError('INVALID_INPUT', `This raffle is ${row.status}; it can no longer be changed.`)
    }
    // Read through tx: player entries wait on this raffle's row while holding pooled connections, so
    // a holder that needed a second connection (getRaffle uses ctx.db) could freeze the pool (lib/locks.ts)
    const before = (await toAdminRaffles({ ...ctx, db: tx as unknown as AppContext['db'] }, [row]))[0] as AdminRaffle
    // Players who already entered were promised these places: an open raffle can gain prizes, never lose them
    if (row.status === 'open' && row.entriesCount > 0 && body.prizes.length < before.prizes.length) {
      throw new HttpError('INVALID_INPUT', `${row.entriesCount} entries are already sold with ${before.prizes.length} prizes on offer; prizes can be added or edited, not removed.`, {
        prizes: `At least ${before.prizes.length}`,
      })
    }
    const { prizes, deadline, mode, threshold, fallback, deliveryNaira, ...fields } = body
    // The guard's rules were shown to players when it opened: they stay as they were
    const guardFields = row.status === 'draft' ? { mode, threshold: mode === 'dated' ? threshold : null, fallback, deliveryNaira } : {}
    if (row.status === 'open' && row.plan) refuseUnguardedEdit(row, body)
    await tx
      .update(raffles)
      .set({ ...fields, ...photoFields(body), ...guardFields, deadline: new Date(deadline), updatedAt: sql`now()` })
      .where(eq(raffles.id, id))
    for (const p of prizes) {
      await tx
        .insert(rafflePrizes)
        .values({ ...p, raffleId: id })
        .onConflictDoUpdate({
          target: [rafflePrizes.raffleId, rafflePrizes.position],
          set: { prizeItem: p.prizeItem, prizeType: p.prizeType, raffsValue: p.raffsValue, costNaira: p.costNaira },
        })
    }
    // Places taken off the end (drafts, or open raffles nobody has entered yet). The audit row keeps them in `before`.
    await tx.delete(rafflePrizes).where(and(eq(rafflePrizes.raffleId, id), gt(rafflePrizes.position, prizes.length)))
    await appendAudit(tx, { adminId, action: 'raffle.update', targetType: 'raffle', targetId: id, before, after: body })
  })
  return getRaffle(ctx, id)
}

/**
 * A live guarded raffle may change only in ways that keep its locked plan
 * true: the threshold still pays for the prizes and the margin, an entry
 * brings in no less, and a sell-out raffle keeps the entries it waits for.
 */
function refuseUnguardedEdit(row: RaffleRow, body: RaffleBody): void {
  const plan = row.plan
  if (!plan) return
  if (body.entryPriceRaffs < row.entryPriceRaffs) {
    throw new HttpError('INVALID_INPUT', `The entry price can go up, not down, once a guarded raffle is live (it is ${row.entryPriceRaffs} Raffs).`, {
      entryPriceRaffs: `At least ${row.entryPriceRaffs}`,
    })
  }
  if (plan.mode === 'sell_out' && body.entriesTarget !== row.entriesTarget) {
    throw new HttpError('INVALID_INPUT', `This raffle draws when its ${row.entriesTarget} entries are sold; players were told that number, so it cannot change.`, {
      entriesTarget: `${row.entriesTarget}`,
    })
  }
  if (body.entriesTarget < plan.threshold) {
    throw new HttpError('INVALID_INPUT', `At least ${plan.threshold} entries must stay on sale: the prizes unlock at ${plan.threshold}.`, {
      entriesTarget: `At least ${plan.threshold}`,
    })
  }
  const physical = body.prizes.filter((p) => p.prizeType === 'physical').length
  const prizeCost = body.prizes.reduce((sum, p) => sum + (p.prizeType === 'raffs_credit' ? p.raffsValue * plan.baseNairaPerRaff : p.costNaira), 0)
  const cost = prizeCost + physical * row.deliveryNaira
  // A promotion already runs below its cost: its prizes may not cost more than when it was approved
  if (plan.promo) {
    if (cost > plan.costNaira) {
      throw new HttpError(
        'INVALID_INPUT',
        `This promotion was approved with ₦${plan.costNaira.toLocaleString('en-NG')} of prizes and delivery; these come to ₦${Math.round(cost).toLocaleString('en-NG')}.`,
        { prizes: 'Over the approved promotion' },
      )
    }
    return
  }
  const covered = Math.floor((plan.threshold * plan.netPerEntryNaira) / (1 + plan.marginPct / 100))
  if (cost > covered) {
    throw new HttpError(
      'INVALID_INPUT',
      `The ${plan.threshold} entries this raffle waits for cover ₦${covered.toLocaleString('en-NG')} of prizes and delivery with your ${plan.marginPct}% margin; these prizes come to ₦${Math.round(cost).toLocaleString('en-NG')}.`,
      { prizes: 'Over the guard' },
    )
  }
}

/** Open -> draft (hidden from players). Refused once anyone has entered: cancel it instead, which refunds them. */
export async function unpublishRaffle(ctx: AppContext, adminId: string, id: string, reason: string): Promise<AdminRaffle> {
  await ctx.db.transaction(async (tx) => {
    const [row] = await tx.select().from(raffles).where(eq(raffles.id, id)).for('update')
    if (!row) throw new HttpError('NOT_FOUND', 'No such raffle.')
    refuseDeleted(row)
    if (row.status !== 'open') throw new HttpError('INVALID_INPUT', `Only an open raffle can be unpublished; this one is ${row.status}.`)
    if (row.entriesCount > 0) {
      throw new HttpError(
        'INVALID_INPUT',
        `${row.entriesCount} entr${row.entriesCount === 1 ? 'y is' : 'ies are'} already sold. Cancel the raffle instead: that refunds everyone.`,
      )
    }
    await tx.update(raffles).set({ status: 'draft', updatedAt: sql`now()` }).where(eq(raffles.id, id))
    // Players are not alerted about a raffle they can no longer see
    const alertsStopped = await cancelBroadcastsFor(tx, { type: 'raffle', id }, ['raffle_new'], new Date(ctx.now()))
    await stopDrawReminders(tx, id, new Date(ctx.now()))
    await appendAudit(tx, { adminId, action: 'raffle.unpublish', targetType: 'raffle', targetId: id, before: { status: 'open' }, after: { status: 'draft', reason, alertsStopped } })
  })
  return getRaffle(ctx, id)
}

/** promo: publish below the guard's target as a promotion (the route checks the admin may) */
export async function openRaffle(ctx: AppContext, adminId: string | null, id: string, promo: { reason: string } | null = null): Promise<AdminRaffle> {
  await ctx.db.transaction(async (tx) => {
    const [row] = await tx.select().from(raffles).where(eq(raffles.id, id)).for('update')
    if (!row) throw new HttpError('NOT_FOUND', 'No such raffle.')
    refuseDeleted(row)
    if (row.status !== 'draft') throw new HttpError('INVALID_INPUT', `This raffle is already ${row.status}.`)
    if (row.deadline.getTime() < ctx.now() + 3_600_000) {
      throw new HttpError('INVALID_INPUT', 'The deadline must be at least an hour away to open a raffle.')
    }
    const prizes = await tx.select().from(rafflePrizes).where(eq(rafflePrizes.raffleId, id))
    if (prizes.length < 1) throw new HttpError('INVALID_INPUT', 'Add at least one prize before publishing.')
    // The money guard: refuses a raffle whose entries would not pay for it, and locks its numbers
    const mode = row.mode === 'sell_out' ? 'sell_out' : 'dated'
    const plan = lockPlan(
      await guardParams(tx, ctx.now()),
      { mode, fallback: row.fallback, threshold: mode === 'dated' ? row.threshold : null, entriesTarget: row.entriesTarget, entryPriceRaffs: row.entryPriceRaffs, deliveryNaira: row.deliveryNaira, prizes },
      new Date(ctx.now()),
      promo ? { at: new Date(ctx.now()).toISOString(), byAdminId: adminId, reason: promo.reason } : null,
    )
    // The draw seed is fixed now and its SHA-256 published, so the result cannot be steered later
    const { seed, commitment } = newDrawSeed()
    await tx
      .update(raffles)
      .set({ status: 'open', openedAt: sql`now()`, drawSeed: seed, seedCommitment: commitment, mode, threshold: plan.threshold, plan, updatedAt: sql`now()` })
      .where(eq(raffles.id, id))
    // The bot tells everyone with new raffle alerts on (queued; sent by the workers)
    const broadcastId = await announceRaffleOpened(tx, row, prizes.length, adminId)
    await appendAudit(tx, { adminId, action: 'raffle.open', targetType: 'raffle', targetId: id, after: { broadcastId, commitment, plan } })
  })
  return getRaffle(ctx, id)
}

/**
 * A promotion on an open raffle (owner, 11 Dec): its prizes are drawn at the
 * deadline whatever sells (at least minEntriesToDraw), instead of a refund or
 * a consolation draw; what it loses is recorded as marketing cost at the draw.
 * Only ever in the players' favour, so it may change after opening; it is
 * not taken back, because players are told.
 */
export async function drawAnyway(ctx: AppContext, adminId: string, id: string, reason: string): Promise<AdminRaffle> {
  await ctx.db.transaction(async (tx) => {
    const [row] = await tx.select().from(raffles).where(eq(raffles.id, id)).for('update')
    if (!row) throw new HttpError('NOT_FOUND', 'No such raffle.')
    refuseDeleted(row)
    if (row.status !== 'open') throw new HttpError('INVALID_INPUT', `Only an open raffle can change this; this one is ${row.status}.`)
    if (!row.plan) throw new HttpError('INVALID_INPUT', 'This raffle opened before the money guard: it already draws at its deadline with whatever sold.')
    if (row.plan.promo) throw new HttpError('INVALID_INPUT', 'This raffle already draws its prizes whatever sells.')
    const promo = { at: new Date(ctx.now()).toISOString(), byAdminId: adminId, reason }
    await tx.update(raffles).set({ plan: { ...row.plan, promo }, updatedAt: sql`now()` }).where(eq(raffles.id, id))
    await appendAudit(tx, { adminId, action: 'raffle.promo', targetType: 'raffle', targetId: id, before: { promo: null }, after: { promo, sold: row.entriesCount, threshold: row.plan.threshold } })
  })
  return getRaffle(ctx, id)
}

/* Users ---------------------------------------------------------------------- */

const referrerName = sql<string | null>`(select r.username from ${users} r where r.id = "users"."referred_by_user_id")`

function toSummary(u: UserRow, referredByUsername: string | null, tagIds: string[] = []): AdminUserSummary {
  return {
    id: u.id,
    telegramId: u.telegramId,
    username: u.username,
    fullName: u.fullName,
    phone: u.phone,
    email: u.email,
    status: u.status,
    balance: u.balanceCache,
    emailVerified: u.email !== null && u.emailVerifiedAt !== null,
    hasPassword: u.passwordHash !== null,
    claimedAt: u.claimedAt?.toISOString() ?? null,
    signedUpAt: u.signedUpAt?.toISOString() ?? null,
    lastSeenAt: u.lastSeenAt?.toISOString() ?? null,
    referredByUsername,
    phoneVerified: u.phone !== null && u.phoneVerifiedAt !== null,
    botBlocked: u.botBlockedAt !== null,
    tagIds,
  }
}

export const USER_FILTERS = ['no_phone', 'with_phone', 'blocked', 'inactive', ...PLAYER_FILTERS] as const
export type UserFilter = (typeof USER_FILTERS)[number]
/** "Inactive" in the players list: not opened the app for this long */
const INACTIVE_DAYS = 2

function userFilterSql(ctx: AppContext, filter: UserFilter | undefined): SQL | undefined {
  switch (filter) {
    case 'no_phone':
      return isNull(users.phone)
    case 'with_phone':
      return isNotNull(users.phone)
    case 'blocked':
      return isNotNull(users.botBlockedAt)
    case 'inactive':
      return lt(sql`coalesce(${users.lastSeenAt}, ${users.createdAt})`, new Date(ctx.now() - INACTIVE_DAYS * 86_400_000))
    case 'holds_raffs':
      return gt(users.balanceCache, 0)
    // Joined on Telegram and never set a password: who a claim link or the bot's account link is for
    case 'unclaimed':
      return and(isNotNull(users.telegramId), isNull(users.passwordHash))
    default:
      return undefined
  }
}

/**
 * The player a handle names (spec 8.4.6): the player id, a username (with or
 * without @), a phone (+234... or 0...), an email or a Telegram id, read by
 * its shape (tags.ts identify). Null when nobody, or more than one player,
 * matches.
 */
export async function resolvePlayer(db: Db, handle: string): Promise<UserRow | null> {
  const match = lookupSql(identify(handle))
  if (!match) return null
  const rows = await db.select().from(users).where(match).limit(2)
  return rows.length === 1 ? (rows[0] ?? null) : null
}

function searchWhere(ctx: AppContext, q: string, filter?: UserFilter, tag?: string): SQL | undefined {
  const term = q.trim()
  const like = `%${term.replace(/[%_\\]/g, (c) => `\\${c}`)}%`
  // A whole handle (id, phone as typed with 0, email, Telegram id) also finds its player exactly
  const exact = term ? lookupSql(identify(term)) : null
  const where = !term
    ? undefined
    : or(ilike(users.username, like), ilike(users.fullName, like), ilike(users.email, like), ilike(users.phone, like), exact ?? undefined)
  return and(where, userFilterSql(ctx, filter), tag ? sql`exists (select 1 from ${userTags} ut where ut.user_id = ${users.id} and ut.tag_id = ${tag}::uuid)` : undefined)
}

/**
 * Search by username, name, email or phone (contains), or any whole player
 * handle; optionally only players without a phone, with one, who blocked the
 * bot, inactive for 2+ days, holding Raffs, or not claimed yet.
 */
export async function searchUsers(ctx: AppContext, q: string, filter?: UserFilter, tag?: string): Promise<AdminUserSummary[]> {
  const rows = await ctx.db
    .select({ u: users, referredBy: referrerName })
    .from(users)
    .where(searchWhere(ctx, q, filter, tag))
    .orderBy(desc(users.createdAt))
    .limit(100)
  const tags = await tagsByUser(ctx, rows.map((r) => r.u.id))
  return rows.map((r) => toSummary(r.u, r.referredBy, tags.get(r.u.id)))
}

/** Most rows one players export carries */
export const USERS_EXPORT_MAX = 50_000

/** GET /users/export.csv: the same search and filter as the list, as name, phone, balance and claimed */
export async function exportUsersCsv(ctx: AppContext, q: string, filter?: UserFilter, tag?: string): Promise<string> {
  const rows = await ctx.db
    .select({
      name: sql<string>`coalesce(${users.fullName}, ${users.tgFirstName}, ${users.username}, '')`,
      username: users.username,
      phone: users.phone,
      balance: users.balanceCache,
      telegramId: users.telegramId,
      passwordHash: users.passwordHash,
      claimedAt: users.claimedAt,
    })
    .from(users)
    .where(searchWhere(ctx, q, filter, tag))
    .orderBy(desc(users.createdAt))
    .limit(USERS_EXPORT_MAX)
  return toCsv([
    ['Name', 'Username', 'Phone', 'Balance (Raffs)', 'Claimed'],
    ...rows.map((r) => [
      r.name,
      r.username,
      r.phone,
      r.balance,
      // A web sign-up has nothing to claim; a Telegram player has claimed once they set a password
      r.telegramId === null ? 'Not needed' : r.passwordHash !== null ? (r.claimedAt ? r.claimedAt.toISOString().slice(0, 10) : 'Yes') : 'No',
    ]),
  ])
}

export async function userDetail(ctx: AppContext, id: string): Promise<AdminUserDetail> {
  const [row] = await ctx.db.select({ u: users, referredBy: referrerName }).from(users).where(eq(users.id, id))
  if (!row) throw new HttpError('NOT_FOUND', 'No such user.')
  const [sum] = await ctx.db.select({ n: sql<number>`coalesce(sum(${ledger.raffs}), 0)::int` }).from(ledger).where(eq(ledger.userId, id))
  const ledgerRows = await ctx.db.select().from(ledger).where(eq(ledger.userId, id)).orderBy(desc(ledger.createdAt)).limit(100)
  const entryRows = await ctx.db
    .select({ e: entries, raffleName: raffles.prizeName })
    .from(entries)
    .innerJoin(raffles, eq(raffles.id, entries.raffleId))
    .where(eq(entries.userId, id))
    .orderBy(desc(entries.createdAt))
    .limit(100)
  const sessionRows = await ctx.db.select().from(sessions).where(eq(sessions.userId, id)).orderBy(desc(sessions.createdAt)).limit(20)
  const [ref] = await ctx.db
    .select({
      people: sql<number>`(select count(*)::int from ${users} p where p.referred_by_user_id = ${id} and p.signed_up_at is not null)`,
      earned: sql<number>`coalesce(sum(${referralEarnings.raffs}) filter (where ${referralEarnings.reversedAt} is null), 0)::int`,
    })
    .from(referralEarnings)
    .where(eq(referralEarnings.referrerUserId, id))
  const u = row.u
  const [streak] = await ctx.db
    .select({
      best: sql<number>`coalesce(max(${dailyCheckins.streak}), 0)::int`,
      lastDay: sql<string | null>`max(${dailyCheckins.day})::text`,
      lastStreak: sql<number | null>`(select c.streak from ${dailyCheckins} c where c.user_id = ${id} order by c.day desc limit 1)`,
    })
    .from(dailyCheckins)
    .where(eq(dailyCheckins.userId, id))
  const offers = await ctx.db
    .select()
    .from(comebackOffers)
    .where(eq(comebackOffers.userId, id))
    .orderBy(desc(comebackOffers.offeredAt))
    .limit(10)
  const messages = await ctx.db
    .select()
    .from(notifications)
    .where(eq(notifications.userId, id))
    .orderBy(desc(notifications.createdAt))
    .limit(30)
  const [delivery] = await ctx.db.select().from(deliveryPoints).where(eq(deliveryPoints.userId, id))
  // An admin is matched to a player by their Telegram account, or by the same email
  const playerTelegramId = row.u.telegramId
  const playerEmail = row.u.email?.toLowerCase() ?? null
  const [admin] =
    playerTelegramId === null && playerEmail === null
      ? []
      : await ctx.db
          .select({ name: adminUsers.name, role: adminUsers.role, status: adminUsers.status })
          .from(adminUsers)
          .where(
            or(
              playerTelegramId === null ? undefined : eq(adminUsers.telegramId, playerTelegramId),
              playerEmail === null ? undefined : sql`lower(${adminUsers.email}) = ${playerEmail}`,
            ),
          )
          .limit(1)
  // The streak is current while its last claim was today or yesterday (Lagos days)
  const today = lagosDay(ctx.now())
  const yesterday = lagosDay(ctx.now() - 86_400_000)
  const lastDay = streak?.lastDay ?? null
  const current = lastDay === today || lastDay === yesterday ? (streak?.lastStreak ?? 0) : 0
  return {
    user: { ...toSummary(u, row.referredBy, (await tagsByUser(ctx, [u.id])).get(u.id)), referralCode: u.referralCode, tgUsername: u.tgUsername, createdAt: u.createdAt.toISOString() },
    admin: admin ?? null,
    ledgerBalance: sum?.n ?? 0,
    ledger: ledgerRows.map((l) => ({
      id: l.id,
      type: l.type,
      raffs: l.raffs,
      stars: l.stars,
      balanceAfter: l.balanceAfter,
      note: l.note,
      createdAt: l.createdAt.toISOString(),
    })),
    entries: entryRows.map(({ e, raffleName }) => ({
      id: e.id,
      raffleName,
      qty: e.qty,
      raffsSpent: e.raffsSpent,
      ticketFrom: e.ticketFrom,
      ticketTo: e.ticketTo,
      createdAt: e.createdAt.toISOString(),
    })),
    sessions: sessionRows.map((s) => ({
      id: s.id,
      createdAt: s.createdAt.toISOString(),
      expiresAt: s.expiresAt.toISOString(),
      revokedAt: s.revokedAt?.toISOString() ?? null,
      revokedReason: s.revokedReason,
    })),
    referrals: { people: ref?.people ?? 0, raffsEarned: ref?.earned ?? 0 },
    engagement: {
      remindersOn: u.remindersOptOutAt === null,
      nextReminderAt: u.nextReminderAt?.toISOString() ?? null,
      remindersSinceLastOpen: u.remindersSinceOpen,
      lastReminderAt: u.lastReminderAt?.toISOString() ?? null,
      botBlockedAt: u.botBlockedAt?.toISOString() ?? null,
      streak: { current, best: streak?.best ?? 0, lastClaimedDay: lastDay },
      comebackOffers: offers.map((o) => ({
        offeredAt: o.offeredAt.toISOString(),
        expiresAt: o.expiresAt.toISOString(),
        claimedAt: o.claimedAt?.toISOString() ?? null,
        raffs: o.raffs,
      })),
    },
    features: await userFeatures(ctx.db, id),
    notifications: messages.map((n) => toAdminNotification(n, u.username)),
    delivery: delivery ? { state: delivery.state, city: delivery.city, motorPark: delivery.motorPark } : null,
  }
}

/** YYYY-MM-DD of the Lagos calendar day (UTC+1, no daylight saving) containing `ms` */
function lagosDay(ms: number): string {
  return new Date(ms + 3_600_000).toISOString().slice(0, 10)
}

/**
 * Attaches a referrer to an account that has none, chosen by any player
 * handle (id, username, phone, email or Telegram id). The referrer earns 10% on this account's entries from now on;
 * earlier entries are not paid back-dated. An existing bond is never replaced
 * (nobody can take someone else's referrals), an account cannot refer itself,
 * and two accounts cannot refer each other. Audited and flagged for review.
 */
export async function assignReferrer(
  ctx: AppContext,
  adminId: string,
  userId: string,
  body: { referrer: string; reason: string },
): Promise<AdminUserDetail> {
  const handle = body.referrer.trim()
  const match = lookupSql(identify(handle))
  if (!match) throw new HttpError('INVALID_INPUT', 'Give the referrer as a username, phone, email or player id.', { referrer: 'Not a player handle' })
  await ctx.db.transaction(async (tx) => {
    const [target] = await tx.select().from(users).where(eq(users.id, userId)).for('update')
    if (!target) throw new HttpError('NOT_FOUND', 'No such player.')
    if (target.referredByUserId) {
      throw new HttpError('INVALID_INPUT', 'This player already has a referrer; it cannot be changed.', { referrer: 'Already set' })
    }
    const found = await tx.select().from(users).where(match).limit(2)
    if (found.length > 1) throw new HttpError('INVALID_INPUT', `More than one player matches ${handle}. Use their username or id.`, { referrer: 'Ambiguous' })
    const referrer = found[0]
    if (!referrer) throw new HttpError('INVALID_INPUT', `No player matches ${handle}.`, { referrer: 'Not found' })
    if (referrer.id === target.id) throw new HttpError('INVALID_INPUT', 'A player cannot refer themselves.', { referrer: 'Same player' })
    if (referrer.referredByUserId === target.id) {
      throw new HttpError('INVALID_INPUT', `@${referrer.username} was referred by this player; two players cannot refer each other.`, { referrer: 'Would loop' })
    }
    if (referrer.status !== 'active') throw new HttpError('INVALID_INPUT', `@${referrer.username} is ${referrer.status}.`, { referrer: 'Not active' })
    await tx
      .update(users)
      .set({ referredByUserId: referrer.id, referredAt: sql`now()`, updatedAt: sql`now()` })
      .where(and(eq(users.id, target.id), sql`${users.referredByUserId} is null`))
    await appendAudit(tx, {
      adminId,
      action: 'user.referrer.assign',
      targetType: 'user',
      targetId: target.id,
      before: { referredByUserId: null },
      after: { referredByUserId: referrer.id, referrerUsername: referrer.username, reason: body.reason },
    })
  })
  await recordSecurityEvent(ctx.db, ctx.log, {
    severity: 'medium',
    category: 'fraud',
    kind: 'referrer_assigned_by_admin',
    ipHash: null,
    route: 'POST /admin/v1/users/:id/referrer',
    userId,
    details: { adminId, referrer: handle, reason: body.reason },
  })
  return userDetail(ctx, userId)
}

/**
 * POST /users/:id/claim-link (spec 8.4.6): a one-time account link for a
 * player who joined on Telegram, has no password yet and cannot be reached by
 * phone or the bot. Earlier admin links for the player are voided first, so
 * only the newest works. The token is returned this once and kept nowhere:
 * only its sha256 is stored, and the audit holds the token row id.
 */
export async function makeClaimLink(ctx: AppContext, adminId: string, userId: string, reason: string, meta: RequestMeta): Promise<ClaimLinkResult> {
  const base = ctx.config.PUBLIC_APP_URL
  if (!base) throw new HttpError('NOT_READY', 'Account links need the app address (PUBLIC_APP_URL) set on the server.')
  const token = newLinkToken()
  const now = ctx.now()
  const expiresAt = new Date(now + CLAIM_LINK_DAYS * 86_400_000)
  const tokenId = await ctx.db.transaction(async (tx) => {
    const [player] = await tx.select().from(users).where(eq(users.id, userId)).for('update')
    if (!player) throw new HttpError('NOT_FOUND', 'No such player.')
    if (player.telegramId === null) throw new HttpError('INVALID_INPUT', 'This player signed up on the web. They sign in with their phone or email and can reset their password there.')
    if (player.passwordHash !== null) throw new HttpError('INVALID_INPUT', 'This player has already claimed their account. They can reset their password from the sign-in page.')
    if (player.status !== 'active') throw new HttpError('INVALID_INPUT', `This player is ${player.status}.`)
    const voided = await tx
      .update(accountClaimTokens)
      .set({ voidedAt: new Date(now) })
      .where(and(eq(accountClaimTokens.userId, userId), eq(accountClaimTokens.source, 'admin'), isNull(accountClaimTokens.usedAt), isNull(accountClaimTokens.voidedAt)))
      .returning({ id: accountClaimTokens.id })
    const [row] = await tx
      .insert(accountClaimTokens)
      .values({ userId, tokenHash: sha256Hex(token), source: 'admin', createdByAdminId: adminId, expiresAt })
      .returning({ id: accountClaimTokens.id })
    if (!row) throw new Error('claim token insert returned no row')
    await appendAudit(tx, {
      adminId,
      action: 'user.claim_link',
      targetType: 'user',
      targetId: userId,
      after: { claimTokenId: row.id, expiresAt: expiresAt.toISOString(), voidedEarlier: voided.length, reason },
      ipHash: meta.ipHash,
    })
    return row.id
  })
  await recordSecurityEvent(ctx.db, ctx.log, {
    severity: 'medium',
    category: 'admin',
    kind: 'claim_link_by_admin',
    ipHash: meta.ipHash,
    route: meta.route,
    requestId: meta.requestId,
    userId,
    details: { adminId, claimTokenId: tokenId, reason },
  })
  const link = new URL('claim', base.replace(/\/*$/, '/'))
  link.hash = `t=${token}`
  return { link: link.toString(), expiresAt: expiresAt.toISOString() }
}

/** Suspending also ends every session, so the player is out immediately. */
export async function setUserStatus(
  ctx: AppContext,
  adminId: string,
  userId: string,
  status: 'active' | 'suspended',
  reason: string,
): Promise<AdminUserDetail> {
  await ctx.db.transaction(async (tx) => {
    const [u] = await tx.select().from(users).where(eq(users.id, userId)).for('update')
    if (!u) throw new HttpError('NOT_FOUND', 'No such user.')
    await tx.update(users).set({ status, updatedAt: sql`now()` }).where(eq(users.id, userId))
    if (status === 'suspended') {
      await tx
        .update(sessions)
        .set({ revokedAt: sql`now()`, revokedReason: 'suspended' })
        .where(and(eq(sessions.userId, userId), sql`${sessions.revokedAt} is null`))
    }
    await appendAudit(tx, {
      adminId,
      action: status === 'suspended' ? 'user.suspend' : 'user.reinstate',
      targetType: 'user',
      targetId: userId,
      before: { status: u.status },
      after: { status, reason },
    })
  })
  return userDetail(ctx, userId)
}

/* Settings ------------------------------------------------------------------- */

export async function getSettingsView(ctx: AppContext): Promise<AdminSettings> {
  const all = await getAllSettings(ctx.db)
  return {
    rate: {
      nairaPerRaff: (all['rate.base_naira_per_raff_kobo'] as number) / 100,
      moveMinPct: all['rate.move_min_pct'] as number,
      moveMaxPct: all['rate.move_max_pct'] as number,
    },
    sales: {
      packages: all['sales.packages'] as SalesSettings['packages'],
      minNaira: all['sales.min_naira'] as number,
      maxNaira: all['sales.max_naira'] as number,
    },
    maxEntriesPerUserPerRaffle: all['limits.max_entries_per_user_per_raffle'] as number | null,
    dailySpendRaffs: all['limits.daily_spend_raffs'] as number | null,
  }
}

export async function putLimits(ctx: AppContext, adminId: string, body: LimitsBody): Promise<AdminSettings> {
  const before = await getSettingsView(ctx)
  await ctx.db.transaction(async (tx) => {
    await putSetting(tx, 'limits.max_entries_per_user_per_raffle', body.maxEntriesPerUserPerRaffle, adminId)
    await putSetting(tx, 'limits.daily_spend_raffs', body.dailySpendRaffs, adminId)
    await appendAudit(tx, { adminId, action: 'settings.limits', targetType: 'settings', before, after: body })
  })
  return getSettingsView(ctx)
}

/* Overview ------------------------------------------------------------------- */

export async function overview(ctx: AppContext): Promise<AdminOverview> {
  const now = ctx.now()
  const dayStart = new Date(Math.floor((now + 3_600_000) / 86_400_000) * 86_400_000 - 3_600_000) // Lagos midnight
  const [u] = await ctx.db
    .select({
      total: sql<number>`count(*)::int`,
      signedUp: sql<number>`count(${users.signedUpAt})::int`,
      today: sql<number>`count(*) filter (where ${users.signedUpAt} >= ${dayStart})::int`,
      active7: sql<number>`count(*) filter (where ${users.lastSeenAt} >= ${new Date(now - 7 * 86_400_000)})::int`,
      outstanding: sql<number>`coalesce(sum(${users.balanceCache}), 0)::int`,
      withPhone: sql<number>`count(${users.phone})::int`,
      // Telegram reach counts only the players who have a Telegram account: web sign-ups have no bot chat (SRV-1)
      blocked: sql<number>`count(*) filter (where ${users.telegramId} is not null and ${users.botBlockedAt} is not null)::int`,
      reachable: sql<number>`count(*) filter (where ${users.telegramId} is not null and ${users.botBlockedAt} is null and ${users.status} = 'active')::int`,
    })
    .from(users)
  const [ledgerSum] = await ctx.db.select({ n: sql<number>`coalesce(sum(${ledger.raffs}), 0)::int` }).from(ledger)
  const [e] = await ctx.db
    .select({ n: sql<number>`count(*)::int`, raffs: sql<number>`coalesce(sum(${entries.raffsSpent}), 0)::int` })
    .from(entries)
    .where(gte(entries.createdAt, dayStart))
  const [r] = await ctx.db
    .select({
      open: sql<number>`count(*) filter (where ${raffles.status} = 'open')::int`,
      drafts: sql<number>`count(*) filter (where ${raffles.status} = 'draft')::int`,
    })
    .from(raffles)
  const [p] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(approvals).where(eq(approvals.status, 'pending'))
  const sev = await ctx.db
    .select({ severity: securityEvents.severity, n: sql<number>`count(*)::int` })
    .from(securityEvents)
    .where(gte(securityEvents.occurredAt, new Date(now - 86_400_000)))
    .groupBy(securityEvents.severity)
  const [raisedRow] = await ctx.db
    .select({
      spent: sql<number>`coalesce((select sum(raffs_spent) from ${entries}), 0)::int`,
      refunded: sql<number>`coalesce((select sum(raffs) from ${ledger} where type = 'refund'), 0)::int`,
    })
    .from(sql`(select 1) as one`)
  const settingsNow = await getSettingsView(ctx)
  const nairaPerRaff = settingsNow.rate.nairaPerRaff
  const raisedRaffs = (raisedRow?.spent ?? 0) - (raisedRow?.refunded ?? 0)
  const quote = await currentQuote(ctx.db, now)
  const outbox = await outboxTotals(ctx.db, new Date(now - 86_400_000))
  const securityLast24h = { low: 0, medium: 0, high: 0, critical: 0 }
  for (const s of sev) securityLast24h[s.severity] = s.n
  return {
    users: { total: u?.total ?? 0, signedUp: u?.signedUp ?? 0, signedUpToday: u?.today ?? 0, activeLast7Days: u?.active7 ?? 0 },
    raised: { raffs: raisedRaffs, naira: Math.round(raisedRaffs * nairaPerRaff), nairaPerRaff },
    entries: { today: e?.n ?? 0, raffsToday: e?.raffs ?? 0 },
    raffles: { open: r?.open ?? 0, drafts: r?.drafts ?? 0 },
    raffsOutstanding: u?.outstanding ?? 0,
    ledgerConsistent: (u?.outstanding ?? 0) === (ledgerSum?.n ?? 0),
    pendingApprovals: p?.n ?? 0,
    securityLast24h,
    rate: rateOf(quote, settingsNow.rate.nairaPerRaff),
    phones: { withPhone: u?.withPhone ?? 0, withoutPhone: (u?.total ?? 0) - (u?.withPhone ?? 0) },
    bot: { reachable: u?.reachable ?? 0, blocked: u?.blocked ?? 0, sentLast24h: outbox.sentLast24h, pending: outbox.pending },
    rewardsPending: (await ctx.db.select({ n: sql<number>`count(*)::int` }).from(consolationRewards).where(eq(consolationRewards.status, 'pending')))[0]?.n ?? 0,
  }
}

/* Security events and audit log (cursor pages) -------------------------------- */

export async function listSecurityEvents(
  ctx: AppContext,
  q: { cursor?: string; limit: number; severity?: string; category?: string },
): Promise<Page<AdminSecurityEvent>> {
  // Cursor "<iso ms>|<id>". occurred_at has microseconds, so compare and order
  // at millisecond precision with the id as tie-break, or rows would be skipped
  const [iso, id] = (q.cursor ?? '').split('|')
  const before = q.cursor ? { at: new Date(iso ?? ''), id: id ?? '' } : null
  if (before && (Number.isNaN(before.at.getTime()) || !/^[0-9a-f-]{36}$/.test(before.id))) {
    throw new HttpError('INVALID_INPUT', 'Malformed cursor.')
  }
  const at = sql`date_trunc('milliseconds', ${securityEvents.occurredAt})`
  const rows = await ctx.db
    .select()
    .from(securityEvents)
    .where(
      and(
        before ? sql`(${at}, ${securityEvents.id}) < (${before.at.toISOString()}::timestamptz, ${before.id}::uuid)` : undefined,
        q.severity ? eq(securityEvents.severity, q.severity as 'low') : undefined,
        q.category ? eq(securityEvents.category, q.category as 'auth') : undefined,
      ),
    )
    .orderBy(desc(at), desc(securityEvents.id))
    .limit(q.limit + 1)
  const page = rows.slice(0, q.limit)
  const last = page[page.length - 1]
  return {
    items: page.map((s) => ({
      id: s.id,
      occurredAt: s.occurredAt.toISOString(),
      severity: s.severity,
      category: s.category,
      kind: s.kind,
      ipHash: s.ipHash,
      userId: s.userId,
      route: s.route,
      requestId: s.requestId,
      details: s.details,
      actionTaken: s.actionTaken,
    })),
    nextCursor: rows.length > q.limit && last ? `${last.occurredAt.toISOString()}|${last.id}` : null,
  }
}

export async function listAudit(ctx: AppContext, q: { cursor?: string; limit: number }): Promise<Page<AdminAuditRow>> {
  const before = q.cursor ? Number(q.cursor) : null
  if (before !== null && !Number.isSafeInteger(before)) throw new HttpError('INVALID_INPUT', 'Malformed cursor.')
  const rows = await ctx.db
    .select({ a: auditLog, admin: adminUsers.name })
    .from(auditLog)
    .leftJoin(adminUsers, eq(adminUsers.id, auditLog.adminId))
    .where(before !== null ? lt(auditLog.seq, before) : undefined)
    .orderBy(desc(auditLog.seq))
    .limit(q.limit + 1)
  const page = rows.slice(0, q.limit)
  const last = page[page.length - 1]
  return {
    items: page.map(({ a, admin }) => ({
      seq: a.seq,
      createdAt: a.createdAt.toISOString(),
      admin,
      action: a.action,
      targetType: a.targetType,
      targetId: a.targetId,
      before: a.before,
      after: a.after,
    })),
    nextCursor: rows.length > q.limit && last ? String(last.a.seq) : null,
  }
}
