/**
 * The money guard (owner decisions of 10 Dec 2026). A raffle may only open if
 * the entries it waits for pay for its prizes, their delivery and the margin,
 * counted the cautious way:
 *
 *   naira per Raff   the lowest the sales site can sell at: the base price,
 *                    minus the largest hourly move down, spread over the
 *                    largest package bonus
 *   payment fee      Paystack (1.5% + ₦100, the ₦100 waived under ₦2,500,
 *                    capped at ₦2,000) plus ₦50, on a typical purchase
 *   referrals        10% of every entry goes to the referrer
 *   free Raffs       the share of Raffs players got without paying (offers,
 *                    streaks, admin credits), measured, never below a floor
 *
 *   net per entry    price x naira per Raff x (1 - fee) x (1 - referral) x (1 - free)
 *   break-even       prize cost + delivery, over net per entry
 *   target           (prize cost + delivery) x (1 + margin), over net per entry
 *
 * A raffle draws its prizes only once its threshold (at least the target) is
 * sold. Below it, at the deadline, it either refunds everyone or runs a
 * consolation draw: at most 3 winners share the pool, which is what came in
 * less the margin, so the margin is never touched.
 *
 * Promotion (owner, 11 Dec): the guard warns, it does not have to block. A
 * super admin may publish a raffle below its target, or tell an open raffle
 * to draw its prizes whatever sells (still at least minEntriesToDraw). Such a
 * raffle always draws its prizes; what it loses against its cost is recorded
 * as marketing cost when it is drawn (promoLoss).
 *
 * Pure functions: the admin form shows the same numbers the server enforces.
 */
import { REFERRAL_PERCENT } from './referral'

export const GUARD_MODES = ['sell_out', 'dated'] as const
export type GuardMode = (typeof GUARD_MODES)[number]
/** Raffles from before the guard keep 'classic': drawn at the deadline with whatever sold */
export type RaffleMode = GuardMode | 'classic'

export const FALLBACKS = ['refund', 'airtime', 'data', 'raffs'] as const
export type Fallback = (typeof FALLBACKS)[number]

export const MODE_LABEL: Record<GuardMode, string> = {
  sell_out: 'Draw when sold out',
  dated: 'Draw on a date',
}
export const FALLBACK_LABEL: Record<Fallback, string> = {
  refund: 'Refund everyone',
  airtime: 'Airtime to up to 3 players',
  data: 'Data to up to 3 players',
  raffs: 'Raffs to up to 3 wallets',
}

/** A sold-out raffle draws this long after its last entry, so players can open the app to watch */
export const SELL_OUT_DRAW_DELAY_MS = 5 * 60_000
/** Minutes from a sell-out to its draw: the raffle's own (locked when published), else the old 5 */
export function sellOutDelayMinutes(plan: { sellOutDelayMinutes?: number } | null | undefined): number {
  return plan?.sellOutDelayMinutes ?? SELL_OUT_DRAW_DELAY_MS / 60_000
}
/** "5 minutes", "1 hour", "1 hour 30 minutes" */
export function minutesText(m: number): string {
  const h = Math.floor(m / 60)
  const r = m % 60
  const part = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`
  return h ? (r ? `${part(h, 'hour')} ${part(r, 'minute')}` : part(h, 'hour')) : part(r, 'minute')
}
/** Shape 3 gives each winner about this share of what they spent on the raffle */
export const CONSOLATION_SPEND_SHARE = 0.6
/** Airtime and data amounts are rounded down to this many naira */
export const REWARD_STEP_NAIRA = 50

export interface FeeRule {
  /** Percent of the payment, e.g. 1.5 */
  percent: number
  /** Flat part, e.g. ₦100 */
  flatNaira: number
  /** The flat part is waived for payments under this, e.g. ₦2,500 */
  flatWaivedUnderNaira: number
  /** The provider's fee never goes above this, e.g. ₦2,000 */
  capNaira: number
  /** Added on top of every payment, e.g. ₦50 */
  extraNaira: number
}

/** Everything the guard needs that is not about one raffle: settings plus what was measured */
export interface GuardParams {
  marginPct: number
  /** Delivery to budget per physical prize unless the raffle says otherwise */
  defaultDeliveryNaira: number
  fee: FeeRule
  /** The payment the fee is worked out on */
  typicalPurchaseNaira: number
  /** True when that is the average of real purchases, false when it is the smallest package */
  typicalPurchaseMeasured: boolean
  baseNairaPerRaff: number
  moveMaxPct: number
  /** The largest bonus any sales package gives */
  maxBonusPct: number
  referralPct: number
  freeShareFloorPct: number
  /** Free Raffs as a share of all Raffs credited in the last 90 days; null with nothing credited */
  freeShareMeasuredPct: number | null
  /** Most entries one player may hold, as a share of the raffle's threshold */
  maxPlayerSharePct: number
  /** The smallest airtime or data reward worth sending */
  minRewardNaira: number
  /** A sell-out raffle is drawn this many minutes after its last entry */
  sellOutDelayMinutes: number
}

export const DEFAULT_FEE: FeeRule = { percent: 1.5, flatNaira: 100, flatWaivedUnderNaira: 2500, capNaira: 2000, extraNaira: 50 }
export const DEFAULT_REFERRAL_PCT = REFERRAL_PERCENT

/** What one payment of `naira` costs in fees. */
export function paymentFee(naira: number, fee: FeeRule): number {
  const provider = (naira * fee.percent) / 100 + (naira >= fee.flatWaivedUnderNaira ? fee.flatNaira : 0)
  return Math.min(fee.capNaira, provider) + fee.extraNaira
}

export interface GuardRates {
  /** The lowest naira a Raff can bring in */
  floorNairaPerRaff: number
  feePct: number
  referralPct: number
  freePct: number
  /** Share of an entry's face value that is kept: (1 - fee)(1 - referral)(1 - free) */
  keptShare: number
}

export function guardRates(p: GuardParams): GuardRates {
  const floorNairaPerRaff = (p.baseNairaPerRaff * (1 - p.moveMaxPct / 100)) / (1 + p.maxBonusPct / 100)
  const typical = Math.max(1, p.typicalPurchaseNaira)
  const feePct = Math.min(100, (paymentFee(typical, p.fee) / typical) * 100)
  const freePct = Math.min(100, Math.max(p.freeShareFloorPct, p.freeShareMeasuredPct ?? 0))
  const keptShare = (1 - feePct / 100) * (1 - p.referralPct / 100) * (1 - freePct / 100)
  return { floorNairaPerRaff, feePct, referralPct: p.referralPct, freePct, keptShare }
}

export interface GuardPrize {
  prizeType: 'physical' | 'raffs_credit'
  raffsValue: number
  costNaira: number
}

export interface GuardInput {
  entryPriceRaffs: number
  prizes: GuardPrize[]
  /** Delivery per physical prize */
  deliveryNaira: number
}

export interface GuardResult {
  /** Physical prizes at their cost, Raffs prizes at the base price */
  prizeCostNaira: number
  deliveryNaira: number
  costNaira: number
  netPerEntryNaira: number
  /** Entries that pay back the cost; null when an entry brings in nothing */
  breakEvenEntries: number | null
  /** Entries that pay back the cost and the margin */
  targetEntries: number | null
  /** 1-based places of physical prizes with no cost entered: the guard cannot work without them */
  missingCosts: number[]
  rates: GuardRates
}

export function evaluateGuard(p: GuardParams, r: GuardInput): GuardResult {
  const rates = guardRates(p)
  const missingCosts: number[] = []
  let prizeCostNaira = 0
  let physical = 0
  r.prizes.forEach((x, i) => {
    if (x.prizeType === 'raffs_credit') prizeCostNaira += Math.max(0, x.raffsValue) * p.baseNairaPerRaff
    else {
      physical += 1
      if (!(x.costNaira > 0)) missingCosts.push(i + 1)
      prizeCostNaira += Math.max(0, x.costNaira)
    }
  })
  prizeCostNaira = Math.round(prizeCostNaira)
  const deliveryNaira = physical * Math.max(0, r.deliveryNaira)
  const costNaira = prizeCostNaira + deliveryNaira
  const netPerEntryNaira = Math.max(0, r.entryPriceRaffs) * rates.floorNairaPerRaff * rates.keptShare
  const per = netPerEntryNaira > 0 ? netPerEntryNaira : null
  return {
    prizeCostNaira,
    deliveryNaira,
    costNaira,
    netPerEntryNaira,
    breakEvenEntries: per ? Math.max(1, Math.ceil(costNaira / per - 1e-9)) : null,
    targetEntries: per ? Math.max(1, Math.ceil((costNaira * (1 + p.marginPct / 100)) / per - 1e-9)) : null,
    missingCosts,
    rates,
  }
}

/** Most entries one player may hold in a raffle with this threshold. */
export function maxEntriesPerPlayer(threshold: number, sharePct: number): number {
  return Math.max(1, Math.floor((threshold * sharePct) / 100))
}

/**
 * What a guarded raffle locked in when it opened. Players were shown these
 * rules, so they never change afterwards; the draw reads them from here.
 */
export interface RafflePlan {
  version: 1
  mode: GuardMode
  fallback: Fallback
  /** Entries that unlock the prizes */
  threshold: number
  maxPerPlayer: number
  marginPct: number
  baseNairaPerRaff: number
  floorNairaPerRaff: number
  feePct: number
  referralPct: number
  freePct: number
  netPerEntryNaira: number
  prizeCostNaira: number
  deliveryNaira: number
  costNaira: number
  breakEvenEntries: number
  targetEntries: number
  minRewardNaira: number
  /** Minutes from selling out to the draw; missing on plans locked before 11 Dec (5) */
  sellOutDelayMinutes?: number
  /** A promotion: the prizes are drawn whatever sells; the loss is marketing cost. Who decided, when and why */
  promo?: PromoDecision
  lockedAt: string
}

export interface PromoDecision {
  at: string
  byAdminId: string | null
  reason: string
}

/** True when the raffle draws its prizes even below its threshold */
export const drawsAnyway = (plan: Pick<RafflePlan, 'promo'> | null | undefined): boolean => !!plan?.promo

/** What one entry brings in at the base price, after payment fees, referral pay and free Raffs */
export function incomePerEntryNaira(entryPriceRaffs: number, r: Pick<RafflePlan, 'baseNairaPerRaff' | 'feePct' | 'referralPct' | 'freePct'>): number {
  return Math.max(0, entryPriceRaffs) * r.baseNairaPerRaff * (1 - r.feePct / 100) * (1 - r.referralPct / 100) * (1 - r.freePct / 100)
}

/**
 * What drawing the prizes with `sold` entries loses: the cost of the prizes
 * and delivery less what the entries brought in at the base price (after
 * fees, referrals and free Raffs). 0 when it pays for itself. This is what
 * a promotion records as marketing cost.
 */
export function promoLoss(
  plan: Pick<RafflePlan, 'costNaira' | 'baseNairaPerRaff' | 'feePct' | 'referralPct' | 'freePct'>,
  sold: number,
  entryPriceRaffs: number,
): { lossNaira: number; incomeNaira: number; costNaira: number } {
  const incomeNaira = Math.round(Math.max(0, sold) * incomePerEntryNaira(entryPriceRaffs, plan))
  return { lossNaira: Math.max(0, plan.costNaira - incomeNaira), incomeNaira, costNaira: plan.costNaira }
}

export type RewardKind = Exclude<Fallback, 'refund'>

/** How a guarded raffle's draw ended, stored on the raffle */
export type RaffleOutcome =
  /** marketingNaira: what a promotion lost, recorded as marketing cost (0 or missing otherwise) */
  /** passed: tickets passed over because their owner did not meet the winner conditions at the draw */
  | { type: 'prizes'; sold: number; marketingNaira?: number; passed?: number[] }
  | { type: 'consolation'; sold: number; threshold: number; shape: ConsolationShape; poolNaira: number; kind: RewardKind; rewardsNaira: number; passed?: number[] }

/** The pool a consolation draw shares: what `sold` entries brought in, less the margin. */
export function consolationPool(plan: Pick<RafflePlan, 'netPerEntryNaira' | 'marginPct'>, sold: number): number {
  return Math.max(0, Math.floor((sold * plan.netPerEntryNaira) / (1 + plan.marginPct / 100)))
}

/** 1 = one big winner, 2 = two share it, 3 = three get about 60% of what they spent */
export type ConsolationShape = 1 | 2 | 3

/** Shapes the pool and the number of different players allow, smallest first. */
export function eligibleShapes(pool: number, players: number, minReward: number): ConsolationShape[] {
  return ([1, 2, 3] as const).filter((k) => players >= k && Math.floor(pool / k) >= Math.max(1, minReward))
}

const down = (n: number, step: number) => Math.floor(n / step) * step

/**
 * Each winner's reward in naira, in place order. `spentNaira` is what each
 * winner spent on the raffle at the base price (used by shape 3 only).
 * Never more than the pool in total, and each at least the minimum.
 */
export function consolationAmounts(shape: ConsolationShape, pool: number, spentNaira: number[], minReward: number, step = REWARD_STEP_NAIRA): number[] {
  const exact = Math.floor(pool / shape)
  const share = down(exact, Math.max(1, step))
  // Round, at least the minimum, never above an exact share: the total stays inside the pool
  const amount = (n: number) => Math.min(exact, Math.max(minReward, Math.min(share, down(n, Math.max(1, step)))))
  if (shape === 3) return spentNaira.slice(0, 3).map((s) => amount(s * CONSOLATION_SPEND_SHARE))
  return Array.from({ length: shape }, () => amount(share))
}

/** How the consolation draw picks, in words (services/draw.ts is the implementation). */
export const CONSOLATION_METHOD =
  'Below its threshold the raffle runs a consolation draw from the same seed. Shapes allowed by the pool, in the order 1, 2, 3 winners: ' +
  'shape = allowed[(SHA-256 of "seed:raffleId:ticketsSold:shape" as a number) mod count]. Then for each place: ticket = 1 + (SHA-256 of ' +
  '"seed:raffleId:ticketsSold:c<place>:try" as a number) mod ticketsSold, adding 1 to try whenever that ticket belongs to a player who has already won, or who did not meet the winner conditions at the draw.'

/** One sentence for players on what happens at the deadline. */
export function drawRuleText(
  r: { prizeName: string; entriesTarget: number; mode: RaffleMode; threshold: number | null; fallback: Fallback; sellOutDelayMinutes?: number; drawsAnyway?: boolean },
  minEntries: number,
): string {
  if (r.mode === 'classic' || !r.threshold || (r.mode === 'dated' && r.drawsAnyway)) {
    return `The draw happens at the deadline, live in the app, if at least ${minEntries} entries were sold; with fewer, every entry is refunded in full.`
  }
  if (r.drawsAnyway) {
    return `The draw starts ${minutesText(sellOutDelayMinutes(r))} after the last of the ${r.threshold.toLocaleString('en-NG')} entries is sold. If they have not all sold by the deadline, the prizes are drawn anyway at the deadline, if at least ${minEntries} entries were sold; with fewer, every entry is refunded in full.`
  }
  const start =
    r.mode === 'sell_out'
      ? `The draw starts ${minutesText(sellOutDelayMinutes(r))} after the last of the ${r.threshold.toLocaleString('en-NG')} entries is sold.`
      : `The prizes are drawn at the deadline if at least ${r.threshold.toLocaleString('en-NG')} entries were sold.`
  const below =
    r.fallback === 'refund'
      ? 'If fewer are sold by the deadline, every entry is refunded in full.'
      : `If fewer are sold by the deadline, the prizes are not drawn; instead up to 3 entrants win ${r.fallback === 'raffs' ? 'Raffs' : r.fallback} from the money raised (with fewer than ${minEntries} entries, everyone is refunded).`
  return `${start} ${below}`
}
