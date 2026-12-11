/**
 * Fixed money-guard inputs for tests that are about something else (admin
 * flows, alerts, copies, seeds): no margin, fees, referral or free share, and
 * ₦10 a Raff, so an entry brings in exactly its face value. The guard's own
 * arithmetic and measurements are tested with the real inputs (guard.test.ts).
 */
import type { GuardParams } from '@raffwin/shared'

export const PLAIN_GUARD: GuardParams = {
  marginPct: 0,
  defaultDeliveryNaira: 0,
  fee: { percent: 0, flatNaira: 0, flatWaivedUnderNaira: 0, capNaira: 0, extraNaira: 0 },
  typicalPurchaseNaira: 1_000,
  typicalPurchaseMeasured: false,
  baseNairaPerRaff: 10,
  moveMaxPct: 0,
  maxBonusPct: 0,
  referralPct: 0,
  freeShareFloorPct: 0,
  freeShareMeasuredPct: null,
  maxPlayerSharePct: 100,
  minRewardNaira: 100,
  sellOutDelayMinutes: 5,
}
