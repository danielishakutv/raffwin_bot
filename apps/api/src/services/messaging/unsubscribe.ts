/**
 * The one-click unsubscribe link every marketing email carries (spec 8.3.2):
 * GET /v1/public/unsubscribe?u=<signed token>, HMAC with JWT_SECRET under its
 * own purpose, naming the player only. The route itself belongs to the
 * public router (it turns contact_email off and shows a plain page).
 */
import type { Config } from '../../config'
import { signToken, UNSUBSCRIBE_PURPOSE, verifyToken } from '../../lib/signed-token'

export function unsubscribeToken(config: Pick<Config, 'JWT_SECRET'>, userId: string): string {
  return signToken(config.JWT_SECRET, UNSUBSCRIBE_PURPOSE, userId)
}

/** The player id in a token, or null when it was not made by unsubscribeToken with this secret */
export function unsubscribeUserId(config: Pick<Config, 'JWT_SECRET'>, token: string): string | null {
  const payload = verifyToken(config.JWT_SECRET, UNSUBSCRIBE_PURPOSE, token)
  return payload && /^[0-9a-f-]{36}$/i.test(payload) ? payload : null
}

/** The full address on the player host (the API is served under /api); null without PUBLIC_APP_URL */
export function unsubscribeUrl(config: Pick<Config, 'JWT_SECRET' | 'PUBLIC_APP_URL'>, userId: string): string | null {
  if (!config.PUBLIC_APP_URL) return null
  const url = new URL('/api/v1/public/unsubscribe', config.PUBLIC_APP_URL)
  url.searchParams.set('u', unsubscribeToken(config, userId))
  return url.toString()
}
