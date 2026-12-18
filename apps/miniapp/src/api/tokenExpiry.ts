/**
 * When an access token runs out, on this device's clock.
 *
 * The API answers accessTokenExpiresAt on its own clock. Comparing that with
 * Date.now() breaks on a phone whose clock is set wrong: 15 minutes fast and
 * every fresh token already looks expired, so each request would first
 * rotate the refresh token (a new session row and cookie every time). The
 * token itself carries iat and exp from the same server clock, so their
 * difference is its true lifetime whatever the phone says; counting that
 * from the moment the answer arrived gives the expiry in local time.
 *
 * A slow phone clock is harmless either way: the API answers AUTH_EXPIRED
 * and session.ts renews once and retries.
 */
import type { AuthSession } from '@raffwin/shared'

/** Longest lifetime believed from a token; anything longer is not one of ours */
const MAX_LIFETIME_MS = 24 * 60 * 60_000
/**
 * When the token cannot be read and the server's expiry is already past (or
 * nearly) on this clock: assume one minute, so a phone with a wrong clock
 * renews once a minute at most instead of before every request.
 */
const FALLBACK_LIFETIME_MS = 60_000

/** The token's own lifetime in ms (exp - iat), or null when it cannot be read */
function lifetimeOf(token: string): number | null {
  const part = token.split('.')[1]
  if (!part) return null
  try {
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='))
    const claims = JSON.parse(json) as { iat?: unknown; exp?: unknown }
    if (typeof claims.iat !== 'number' || typeof claims.exp !== 'number') return null
    const ms = (claims.exp - claims.iat) * 1000
    return ms > 0 && ms <= MAX_LIFETIME_MS ? ms : null
  } catch (error) {
    console.warn('[session] the access token could not be read; using the server expiry', error)
    return null
  }
}

/** The local time (epoch ms) at which `session`'s access token stops working, given when its answer arrived */
export function localExpiry(session: AuthSession, receivedAt: number): number {
  const lifetime = lifetimeOf(session.accessToken)
  if (lifetime !== null) return receivedAt + lifetime
  const serverSays = session.accessTokenExpiresAt
  return serverSays - receivedAt > FALLBACK_LIFETIME_MS ? serverSays : receivedAt + FALLBACK_LIFETIME_MS
}
