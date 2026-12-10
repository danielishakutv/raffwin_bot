/**
 * This hour's rate and the packages for anyone, signed in or not (GET /api/rate,
 * the front page). The rate changes once an hour, so one answer from the game
 * is kept for a minute: however many people open the page, the game is asked
 * at most about once a minute, and never twice at the same moment.
 *
 * If the game cannot be reached, the last rate is still shown until its hour
 * ends (it is still the true rate); after that the page says the rate cannot
 * be shown, never an old number. A failure is not retried for 15 seconds.
 */
import type { RateResponse } from '@raffwin/relay'
import type { AppContext } from '../context'

export interface PublicRate {
  nairaPerRaff: number
  /** When this rate ends and the next one starts (ISO) */
  validUntil: string
  packages: RateResponse['sales']['packages']
  minNaira: number
  maxNaira: number
}

export const PUBLIC_RATE_MAX_AGE_MS = 60_000
export const PUBLIC_RATE_RETRY_MS = 15_000

function toPublic(r: RateResponse): PublicRate {
  return {
    nairaPerRaff: r.rate.nairaPerRaffKobo / 100,
    validUntil: r.rate.validUntil,
    packages: r.sales.packages,
    minNaira: r.sales.minNaira,
    maxNaira: r.sales.maxNaira,
  }
}

export function publicRateSource(ctx: AppContext): () => Promise<PublicRate | null> {
  let held: { value: PublicRate; fetchedAt: number } | null = null
  let failedAt: number | null = null
  let inFlight: Promise<PublicRate | null> | null = null

  const stillTrue = (now: number) => (held && Date.parse(held.value.validUntil) > now ? held.value : null)

  return async () => {
    const now = ctx.now()
    if (held && now - held.fetchedAt < PUBLIC_RATE_MAX_AGE_MS && stillTrue(now)) return held.value
    if (failedAt !== null && now - failedAt < PUBLIC_RATE_RETRY_MS) return stillTrue(now)

    inFlight ??= (async () => {
      const r = await ctx.mainApi.rate()
      if (r.ok) {
        held = { value: toPublic(r.data), fetchedAt: ctx.now() }
        failedAt = null
        return held.value
      }
      failedAt = ctx.now()
      ctx.log.warn({ relay: 'rate', ...(r.refused ? { refused: r.refused } : { error: r.error }) }, 'rate lookup failed')
      return null
    })().finally(() => {
      inFlight = null
    })
    return (await inFlight) ?? stillTrue(ctx.now())
  }
}
