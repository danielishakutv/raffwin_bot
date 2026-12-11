import { describe, expect, it } from 'vitest'
import {
  consolationAmounts,
  consolationPool,
  DEFAULT_FEE,
  drawRuleText,
  eligibleShapes,
  evaluateGuard,
  guardRates,
  maxEntriesPerPlayer,
  paymentFee,
  type GuardParams,
} from './guard'

/** The owner's settings of 10 Dec: 30% margin, ₦2,000 delivery, Paystack + ₦50, 15% cap */
const params: GuardParams = {
  marginPct: 30,
  defaultDeliveryNaira: 2_000,
  fee: DEFAULT_FEE,
  typicalPurchaseNaira: 5_000,
  typicalPurchaseMeasured: true,
  baseNairaPerRaff: 10,
  moveMaxPct: 15,
  maxBonusPct: 15,
  referralPct: 10,
  freeShareFloorPct: 10,
  freeShareMeasuredPct: 25,
  maxPlayerSharePct: 15,
  minRewardNaira: 100,
  sellOutDelayMinutes: 5,
}

describe('the payment fee', () => {
  it('is Paystack (1.5% + ₦100, waived under ₦2,500, capped at ₦2,000) plus ₦50', () => {
    expect(paymentFee(1_000, DEFAULT_FEE)).toBe(15 + 50)
    expect(paymentFee(2_500, DEFAULT_FEE)).toBe(37.5 + 100 + 50)
    expect(paymentFee(5_000, DEFAULT_FEE)).toBe(75 + 100 + 50)
    expect(paymentFee(500_000, DEFAULT_FEE)).toBe(2_000 + 50)
  })
})

describe('the guard', () => {
  it('values a Raff at the lowest price it can sell for, and keeps only what is not fees, referrals or free Raffs', () => {
    const r = guardRates(params)
    expect(r.floorNairaPerRaff).toBeCloseTo((10 * 0.85) / 1.15, 9)
    expect(r.feePct).toBeCloseTo(4.5, 9)
    // The measured share wins over a lower floor
    expect(r.freePct).toBe(25)
    expect(r.keptShare).toBeCloseTo(0.955 * 0.9 * 0.75, 9)
    expect(guardRates({ ...params, freeShareMeasuredPct: 3 }).freePct).toBe(10)
    expect(guardRates({ ...params, freeShareMeasuredPct: null }).freePct).toBe(10)
  })

  it('works out break-even and the target with margin for a phone', () => {
    const g = evaluateGuard(params, {
      entryPriceRaffs: 50,
      deliveryNaira: 2_000,
      prizes: [
        { prizeType: 'physical', raffsValue: 0, costNaira: 250_000 },
        { prizeType: 'raffs_credit', raffsValue: 500, costNaira: 0 },
      ],
    })
    expect(g.prizeCostNaira).toBe(255_000)
    expect(g.deliveryNaira).toBe(2_000)
    expect(g.costNaira).toBe(257_000)
    const net = 50 * ((10 * 0.85) / 1.15) * 0.955 * 0.9 * 0.75
    expect(g.netPerEntryNaira).toBeCloseTo(net, 9)
    expect(g.breakEvenEntries).toBe(Math.ceil(257_000 / net))
    expect(g.targetEntries).toBe(Math.ceil((257_000 * 1.3) / net))
    // The target always pays for the prizes, delivery and the margin
    expect((g.targetEntries as number) * net).toBeGreaterThanOrEqual(257_000 * 1.3)
    expect(g.missingCosts).toEqual([])
  })

  it('cannot work without the cost of every physical prize, nor with a free entry', () => {
    const g = evaluateGuard(params, { entryPriceRaffs: 50, deliveryNaira: 0, prizes: [{ prizeType: 'physical', raffsValue: 0, costNaira: 0 }] })
    expect(g.missingCosts).toEqual([1])
    const free = evaluateGuard(params, { entryPriceRaffs: 0, deliveryNaira: 0, prizes: [{ prizeType: 'raffs_credit', raffsValue: 10, costNaira: 0 }] })
    expect(free.targetEntries).toBeNull()
  })

  it('caps one player at 15% of the threshold, never below one entry', () => {
    expect(maxEntriesPerPlayer(1000, 15)).toBe(150)
    expect(maxEntriesPerPlayer(5, 15)).toBe(1)
  })
})

describe('the consolation draw', () => {
  const plan = { netPerEntryNaira: 260, marginPct: 30 }

  it('shares what came in less the margin', () => {
    expect(consolationPool(plan, 1000)).toBe(Math.floor((1000 * 260) / 1.3))
    expect(consolationPool(plan, 0)).toBe(0)
  })

  it('allows a shape only with enough different players and at least the minimum each', () => {
    expect(eligibleShapes(10_000, 5, 100)).toEqual([1, 2, 3])
    expect(eligibleShapes(10_000, 2, 100)).toEqual([1, 2])
    expect(eligibleShapes(250, 5, 100)).toEqual([1, 2])
    expect(eligibleShapes(99, 5, 100)).toEqual([])
  })

  it('never pays out more than the pool, in any shape', () => {
    const pool = 200_000
    expect(consolationAmounts(1, pool, [5_000], 100)).toEqual([200_000])
    expect(consolationAmounts(2, pool, [5_000, 1_000], 100)).toEqual([100_000, 100_000])
    // About 60% of what each spent, rounded down to ₦50, at least the minimum, at most a third of the pool
    expect(consolationAmounts(3, pool, [5_000, 120, 900_000], 100)).toEqual([3_000, 100, 66_650])
    for (const shape of [1, 2, 3] as const) {
      const paid = consolationAmounts(shape, 1_234, [999_999, 999_999, 999_999], 100)
      expect(paid.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(1_234)
    }
  })
})

describe('the rule players read', () => {
  it('says when the draw happens and what happens below the threshold', () => {
    const base = { prizeName: 'Phone', entriesTarget: 1000, threshold: 800 }
    expect(drawRuleText({ ...base, mode: 'dated', fallback: 'airtime' }, 5)).toMatch(/at least 800 entries.*up to 3 entrants win airtime/)
    expect(drawRuleText({ ...base, mode: 'sell_out', fallback: 'refund' }, 5)).toMatch(/5 minutes after the last of the 800 entries.*refunded in full/)
    expect(drawRuleText({ ...base, mode: 'classic', fallback: 'refund', threshold: null }, 5)).toMatch(/at least 5 entries/)
    expect(drawRuleText({ ...base, mode: 'sell_out', fallback: 'refund', sellOutDelayMinutes: 90 }, 5)).toMatch(/starts 1 hour 30 minutes after/)
    expect(drawRuleText({ ...base, mode: 'sell_out', fallback: 'refund', sellOutDelayMinutes: 1 }, 5)).toMatch(/starts 1 minute after/)
  })
})
