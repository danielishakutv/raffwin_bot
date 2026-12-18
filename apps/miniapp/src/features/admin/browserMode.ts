/**
 * Where the admin opens (docs/WEB-APP-SPEC.md 8.5.1). The admin is always a
 * normal browser page now; there is no Telegram mode to tell apart.
 *   - On the admin's own host (VITE_ADMIN_URL), every page is the admin.
 *   - On the player host, /admin forwards to the admin host when the build
 *     names one, and renders the admin in place only in builds without it.
 *
 * The decision itself lives in app/adminRoute.ts (App imports it eagerly);
 * these are the admin's older names for the same answers, kept so nothing
 * that imports them breaks. Kept tiny on purpose.
 */
import { useSyncExternalStore } from 'react'
import { adminHostUrl, isAdminHost, isAdminPath } from '@/app/adminRoute'

/** True when this page is the admin: the admin host, or /admin on the player host. */
export function isBrowserAdminRoute(): boolean {
  return isAdminHost() || isAdminPath(window.location.pathname)
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener('popstate', onChange)
  return () => window.removeEventListener('popstate', onChange)
}

/** Follows the address bar (back and forward), so leaving /admin switches modes without a reload. */
export function useBrowserAdminRoute(): boolean {
  return useSyncExternalStore(subscribe, isBrowserAdminRoute, () => false)
}

/** The address where a computer opens the admin. */
export function desktopAdminUrl(): string {
  return adminHostUrl() ?? (isAdminHost() ? `${window.location.origin}/` : `${window.location.origin}/admin`)
}

/** The admin host to forward to when the admin was opened somewhere else, else null. */
export function movedAdminUrl(): string | null {
  return adminHostUrl()
}
