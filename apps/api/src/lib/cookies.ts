/**
 * The web app's refresh cookie (spec 1.3 and 8.1): rw_rt holds the refresh
 * token, HttpOnly so page scripts cannot read it, SameSite=Strict so another
 * site cannot send it, Path=/ so /v1/auth/refresh sees it. Secure everywhere
 * except development and test, where the app runs on http://localhost.
 *
 * Express has no cookie parser mounted (the Mini App never used cookies), so
 * parseCookies reads the Cookie header itself.
 */
import { REFRESH_COOKIE } from '@raffwin/shared/web-auth'
import type { Config } from '../config'

export { REFRESH_COOKIE }

/** name -> value from a Cookie header. Later duplicates do not replace the first (as browsers send the most specific first). */
export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>()
  if (!header) return out
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq < 1) continue
    const name = part.slice(0, eq).trim()
    if (!name || out.has(name)) continue
    let value = part.slice(eq + 1).trim()
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1)
    try {
      out.set(name, decodeURIComponent(value))
    } catch (error) {
      // A malformed %-escape: the cookie is unusable, so it is left out rather than guessed at
      if (!(error instanceof URIError)) throw error
    }
  }
  return out
}

/** The refresh token sent with this request, or null */
export function readRefreshCookie(header: string | undefined): string | null {
  const value = parseCookies(header).get(REFRESH_COOKIE)
  return value ? value : null
}

function secureFlag(config: Pick<Config, 'NODE_ENV'>): string {
  return config.NODE_ENV === 'development' || config.NODE_ENV === 'test' ? '' : '; Secure'
}

/** Set-Cookie value that stores a refresh token until expiresAtMs */
export function refreshCookie(config: Pick<Config, 'NODE_ENV'>, token: string, expiresAtMs: number, nowMs: number): string {
  const maxAge = Math.max(0, Math.floor((expiresAtMs - nowMs) / 1000))
  return `${REFRESH_COOKIE}=${encodeURIComponent(token)}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Strict${secureFlag(config)}`
}

/** Set-Cookie value that removes the refresh cookie (sign-out, a refused refresh) */
export function clearRefreshCookie(config: Pick<Config, 'NODE_ENV'>): string {
  return `${REFRESH_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict${secureFlag(config)}`
}
