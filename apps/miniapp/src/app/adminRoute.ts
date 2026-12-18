/**
 * Where the admin renders (docs/WEB-APP-SPEC.md 5.1 and 8.5.1):
 * - on the admin's own host (VITE_ADMIN_URL), every page is the admin;
 * - on the player host, /admin forwards to the admin host when the build names
 *   one, and renders the admin in place only in builds without that setting.
 *
 * Decided once per page load, before the router mounts. Kept tiny: App imports
 * it eagerly, while the admin itself loads on demand.
 * The admin package reads these through features/admin/browserMode.ts, which
 * only wraps them; this file is the one place the rule lives.
 */
import { env } from '@/services/env'
import { hasLinkToken, prepareLaunchUrl, takeLinkToken } from '@/services/launch'

/** The admin host's origin, or '' when the build names none (or names it wrongly) */
const adminOrigin: string = (() => {
  if (!env.adminUrl) return ''
  try {
    return new URL(env.adminUrl).origin
  } catch (error) {
    // A bad build setting must not take the player app down: the admin stays at /admin
    console.error(`VITE_ADMIN_URL is not a valid address (${env.adminUrl}); the admin stays at /admin`, error)
    return ''
  }
})()

/** True on the admin's own host */
export function isAdminHost(): boolean {
  return adminOrigin !== '' && window.location.origin === adminOrigin
}

/** /admin and anything under it */
export function isAdminPath(pathname: string): boolean {
  return pathname === '/admin' || pathname.startsWith('/admin/')
}

/** True when this page load is the admin, not the player app */
export function opensAdmin(): boolean {
  // An old #/admin link must already be /admin when this is asked (idempotent)
  prepareLaunchUrl()
  return isAdminHost() || isAdminPath(window.location.pathname)
}

/** The admin host to forward to from the player host, or null when the admin renders in place */
export function adminHostUrl(): string | null {
  return adminOrigin && !isAdminHost() ? `${adminOrigin}/` : null
}

/**
 * Where /admin on the player host forwards to (spec 8.5.1), worked out
 * without touching the page. A reset link that landed on the player host
 * (/admin/reset#t=..., made by an API whose ADMIN_APP_URL is unset) keeps
 * its page and its token: launch.ts already took the token into memory, and
 * it goes back into a fragment on the admin host, so it never reaches a
 * server or a log. Anything else goes to the admin's home.
 */
export function adminForwardTarget(adminHost: string, pathname: string, linkToken: string | null): string {
  const home = `${adminHost.replace(/\/+$/, '')}/`
  // Without a token the reset page still opens there, and says the link is incomplete
  if (/^\/admin\/reset\/?$/.test(pathname)) return linkToken ? `${home}reset#t=${encodeURIComponent(linkToken)}` : `${home}reset`
  return home
}

/**
 * The address to leave for at once, before any admin code downloads, or null
 * when this page load renders the admin itself. Uses up the held #t= token.
 */
export function adminForwardUrl(): string | null {
  const host = adminHostUrl()
  if (!host || !isAdminPath(window.location.pathname)) return null
  return adminForwardTarget(host, window.location.pathname, hasLinkToken() ? takeLinkToken() : null)
}
