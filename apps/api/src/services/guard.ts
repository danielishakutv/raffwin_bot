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
  type Fallback,
  type GuardInput,
  type GuardMode,
  type GuardParams,
  type GuardResult,
  type RafflePlan,
} from '@raffwin/shared'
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

/** Why this raffle cannot open as it stands, in words for the admin; null when it can. */
export function planProblem(params: GuardParams, req: PlanRequest, g: GuardResult = evaluateGuard(params, req)): string | null {
  if (g.missingCosts.length) {
    return `Enter what the ${g.missingCosts.length === 1 ? `prize in place ${g.missingCosts[0]}` : `prizes in places ${g.missingCosts.join(', ')}`} costs to buy: the guard needs it to work out the entries to sell.`
  }
  if (!g.targetEntries || !g.breakEvenEntries) return 'An entry brings in nothing at the current rate and fees. Raise the entry price.'
  const threshold = req.mode === 'sell_out' ? req.entriesTarget : (req.threshold ?? g.targetEntries)
  if (threshold < g.targetEntries) {
    return `${threshold.toLocaleString('en-NG')} entries do not cover the prizes, delivery and your ${params.marginPct}% margin: it needs at least ${g.targetEntries.toLocaleString('en-NG')} (break-even ${g.breakEvenEntries.toLocaleString('en-NG')}). Raise the entries or the entry price, or choose a cheaper prize.`
  }
  if (req.mode === 'dated' && req.entriesTarget < threshold) {
    return `Put at least ${threshold.toLocaleString('en-NG')} entries on sale: the prizes unlock at ${threshold.toLocaleString('en-NG')}.`
  }
  return null
}

/** The plan a raffle locks when it opens. Throws INVALID_INPUT when the guard refuses. */
export function lockPlan(params: GuardParams, req: PlanRequest, at: Date): RafflePlan {
  const g = evaluateGuard(params, req)
  const problem = planProblem(params, req, g)
  if (problem) throw new HttpError('INVALID_INPUT', problem)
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
    lockedAt: at.toISOString(),
  }
}
