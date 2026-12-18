/**
 * The hourly naira price of a Raff, as the UI sees it (GET /v1/rate). The rule
 * itself (a move within the admin's range, every clock hour) lives in
 * @raffwin/shared. The demo rate provider retired with the in-browser mock.
 *
 * Buying Raffs uses the top-up quote (GET /v1/topup/options) and the integer
 * maths in @raffwin/shared (topupQuote), never these display helpers.
 */
import { RATE_TTL_MS, type RateQuote } from '@raffwin/shared'

export type { RateQuote }
export { RATE_TTL_MS }

export function isRateValid(quote: RateQuote | null | undefined, now: number = Date.now()): quote is RateQuote {
  return !!quote && now >= quote.issuedAt && now < quote.expiresAt
}

/** Raffs for a Naira amount at a quote (rounds down in the house's favour). Display only. */
export function nairaToRaffs(naira: number, quote: RateQuote): number {
  return Math.max(0, Math.floor(naira / quote.nairaPerRaff))
}

/** About how many Naira a Raffs amount is worth at a quote. Display only. */
export function raffsToNaira(raffs: number, quote: RateQuote): number {
  return Math.round(raffs * quote.nairaPerRaff)
}
