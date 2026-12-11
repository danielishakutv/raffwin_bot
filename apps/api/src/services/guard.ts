/**
 * The money guard's inputs, from settings and from what really happened
 * (@raffwin/shared guard.ts holds the arithmetic):
 *
 *   typical purchase   the average sales-site payment of the last 90 days
 *                      once there are at least 5, else the smallest package
 *                      (the fee is a bigger share of a small payment)
 *   free Raffs share   bonus and admin credits over everything credited in
 *                      the last 90 days (purchases and vouchers are paid for;
 *                      referral Raffs are counted on their own, prizes and
 *                      refunds belong to their raffles), never below the floor
 */
import { and, gte, sql } from 'drizzle-orm'
import {
  DEFAULT_REFERRAL_PCT,
  evaluateGuard,
  maxEntriesPerPlayer,
  minEntriesToDraw,
  promoLoss,
  type Fallback,
  type GuardInput,
  type GuardMode,
  type GuardParams,
  type GuardResult,
  type PromoDecision,
  type RafflePlan,
} from '@raffwin/shared'
import type { GuardWarning } from '@raffwin/shared/admin-types'
import type { Db } from '../db/client'
import { ledger, purchases } from '../db/schema'
import { HttpError } from '../lib/http-error'
import { getSetting } from './settings'

type Reader = Pick<Db, 'select'>

const WINDOW_MS = 90 * 86_400_000
const MIN_PURCHASES_TO_MEASURE = 5

export async function guardParams(db: Reader, now: number): Promise<GuardParams> {
  const since = new Date(now - WINDOW_MS)
  const [bought] = await db
    .select({ n: sql<number>`count(*)::int`, kobo: sql<number>`coalesce(sum(${purchases.nairaKobo}), 0)::bigint`.mapWith(Number) })
    .from(purchases)
    .where(gte(purchases.createdAt, since))
  const [credits] = await db
    .select({
      paid: sql<number>`coalesce(sum(${ledger.raffs}) filter (where ${ledger.type} in ('purchase', 'voucher')), 0)::bigint`.mapWith(Number),
      free: sql<number>`coalesce(sum(${ledger.raffs}) filter (where ${ledger.type} = 'bonus' or (${ledger.type} = 'adjustment' and ${ledger.raffs} > 0)), 0)::bigint`.mapWith(Number),
    })
    .from(ledger)
    .where(and(gte(ledger.createdAt, since)))

  const packages = await getSetting(db, 'sales.packages')
  const smallest = packages.length ? Math.min(...packages.map((p) => p.naira)) : await getSetting(db, 'sales.min_naira')
  const measured = (bought?.n ?? 0) >= MIN_PURCHASES_TO_MEASURE
  const paid = credits?.paid ?? 0
  const free = credits?.free ?? 0

  return {
    marginPct: await getSetting(db, 'guard.margin_pct'),
    defaultDeliveryNaira: await getSetting(db, 'guard.delivery_naira'),
    fee: await getSetting(db, 'guard.fee'),
    typicalPurchaseNaira: measured ? Math.round((bought?.kobo ?? 0) / 100 / (bought?.n ?? 1)) : smallest,
    typicalPurchaseMeasured: measured,
    baseNairaPerRaff: (await getSetting(db, 'rate.base_naira_per_raff_kobo')) / 100,
    moveMaxPct: Math.max(await getSetting(db, 'rate.move_min_pct'), await getSetting(db, 'rate.move_max_pct')),
    maxBonusPct: packages.reduce((m, p) => Math.max(m, p.bonusPercent), 0),
    referralPct: DEFAULT_REFERRAL_PCT,
    freeShareFloorPct: await getSetting(db, 'guard.free_floor_pct'),
    freeShareMeasuredPct: paid + free > 0 ? Math.round((free / (paid + free)) * 1000) / 10 : null,
    maxPlayerSharePct: await getSetting(db, 'guard.player_share_pct'),
    minRewardNaira: await getSetting(db, 'guard.min_reward_naira'),
    sellOutDelayMinutes: await getSetting(db, 'guard.sell_out_delay_min'),
  }
}

export interface PlanRequest extends GuardInput {
  mode: GuardMode
  fallback: Fallback
  /** The admin's threshold; null = the guard's target */
  threshold: number | null
  entriesTarget: number
}

/**
 * What the guard says about a raffle before it opens. problem: it cannot open
 * until fixed (a prize without a cost, nothing per entry, fewer on sale than
 * the threshold). warning: it is below the target, so it opens only as a
 * promotion that a super admin approves, and this is what it risks.
 */
export function planCheck(params: GuardParams, req: PlanRequest, g: GuardResult = evaluateGuard(params, req)): { problem: string | null; warning: GuardWarning | null } {
  if (g.missingCosts.length) {
    return {
      problem: `Enter what the ${g.missingCosts.length === 1 ? `prize in place ${g.missingCosts[0]}` : `prizes in places ${g.missingCosts.join(', ')}`} costs to buy: the guard needs it to work out the entries to sell.`,
      warning: null,
    }
  }
  if (!g.targetEntries || !g.breakEvenEntries) return { problem: 'An entry brings in nothing at the current rate and fees. Raise the entry price.', warning: null }
  const threshold = req.mode === 'sell_out' ? req.entriesTarget : (req.threshold ?? g.targetEntries)
  if (req.mode === 'dated' && req.entriesTarget < threshold) {
    return { problem: `Put at least ${threshold.toLocaleString('en-NG')} entries on sale: the prizes unlock at ${threshold.toLocaleString('en-NG')}.`, warning: null }
  }
  if (threshold >= g.targetEntries) return { problem: null, warning: null }
  return { problem: null, warning: guardWarning(params, req, g, threshold) }
}

/** Below the target: what drawing the prizes at the threshold, and at the fewest entries a draw allows, would lose */
function guardWarning(params: GuardParams, req: PlanRequest, g: GuardResult, threshold: number): GuardWarning {
  const breakEven = g.breakEvenEntries ?? 0
  const rates = { costNaira: g.costNaira, baseNairaPerRaff: params.baseNairaPerRaff, feePct: g.rates.feePct, referralPct: g.rates.referralPct, freePct: g.rates.freePct }
  const atThreshold = promoLoss(rates, threshold, req.entryPriceRaffs).lossNaira
  const worstEntries = minEntriesToDraw(req.prizes.length)
  const worst = promoLoss(rates, worstEntries, req.entryPriceRaffs).lossNaira
  const n = (x: number) => x.toLocaleString('en-NG')
  const short =
    threshold < breakEven
      ? `${n(threshold)} entries do not pay for the prizes and delivery (break-even ${n(breakEven)}): drawn at ${n(threshold)}, it loses about ₦${n(atThreshold)}.`
      : `${n(threshold)} entries pay for the prizes but not your ${params.marginPct}% margin (target ${n(g.targetEntries as number)}).`
  return {
    text: `${short} Published as a promotion, the prizes are drawn whatever sells; with only ${n(worstEntries)} entries it would lose about ₦${n(worst)}. Any loss is recorded as marketing cost.`,
    lossAtThresholdNaira: atThreshold,
    worstLossNaira: worst,
    worstEntries,
  }
}

/**
 * The plan a raffle locks when it opens. Throws INVALID_INPUT when the guard
 * refuses: always for a problem; for a warning unless it opens as a promotion.
 */
export function lockPlan(params: GuardParams, req: PlanRequest, at: Date, promo: PromoDecision | null = null): RafflePlan {
  const g = evaluateGuard(params, req)
  const { problem, warning } = planCheck(params, req, g)
  if (problem) throw new HttpError('INVALID_INPUT', problem)
  if (warning && !promo) throw new HttpError('INVALID_INPUT', `${warning.text} Publish it as a promotion to go ahead.`)
  const threshold = req.mode === 'sell_out' ? req.entriesTarget : (req.threshold ?? (g.targetEntries as number))
  return {
    version: 1,
    mode: req.mode,
    fallback: req.fallback,
    threshold,
    maxPerPlayer: maxEntriesPerPlayer(threshold, params.maxPlayerSharePct),
    marginPct: params.marginPct,
    baseNairaPerRaff: params.baseNairaPerRaff,
    floorNairaPerRaff: g.rates.floorNairaPerRaff,
    feePct: g.rates.feePct,
    referralPct: g.rates.referralPct,
    freePct: g.rates.freePct,
    netPerEntryNaira: g.netPerEntryNaira,
    prizeCostNaira: g.prizeCostNaira,
    deliveryNaira: g.deliveryNaira,
    costNaira: g.costNaira,
    breakEvenEntries: g.breakEvenEntries as number,
    targetEntries: g.targetEntries as number,
    minRewardNaira: params.minRewardNaira,
    sellOutDelayMinutes: params.sellOutDelayMinutes,
    ...(promo ? { promo } : {}),
    lockedAt: at.toISOString(),
  }
}
