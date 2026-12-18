/**
 * Where the admin renders (docs/WEB-APP-SPEC.md 5.1 and 8.5.1):
 * - on the admin's own host (VITE_ADMIN_URL), every page is the admin;
 * - on the player host, /admin forwards to the admin host when the build names
 *   one, and renders the admin in place only in builds without that setting.
 *
 * Decided once per page load, before the router mounts. Kept tiny: App imports
 * it eagerly, while the admin itself loads on demand.
 * (features/admin/browserMode.ts holds the older hash-based version of these
 * checks; it belongs to the admin package and is no longer used here.)
 */
import { env } from '@/services/env'
import { prepareLaunchUrl } from '@/services/launch'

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
