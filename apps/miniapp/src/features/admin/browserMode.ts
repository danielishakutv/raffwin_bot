/**
 * Desktop admin: outside Telegram, the #/admin route opens the admin with its
 * own sign-in (master password, username, password, then a code from the bot)
 * instead of the Telegram gate. Every other route outside Telegram keeps the gate.
 *
 * When the build names an admin host (VITE_ADMIN_URL, e.g. super.<domain>), the
 * admin lives there: every page of that host is the admin, and #/admin on the
 * player host forwards to it.
 *
 * Kept tiny on purpose: App.tsx imports it eagerly, the admin itself loads lazily.
 */
import { useSyncExternalStore } from 'react'
import { env } from '@/services/env'
import { isInsideTelegram } from '@/services/telegram'

const isAdminHash = (hash: string) => hash === '#/admin' || hash.startsWith('#/admin/') || hash.startsWith('#/admin?')

/** The admin host's origin, or '' when the build names none (or names it wrongly). */
const adminOrigin: string = (() => {
  if (!env.adminUrl) return ''
  try {
    return new URL(env.adminUrl).origin
  } catch (err) {
    // A bad build setting must not take the player app down: keep the admin at #/admin
    console.error(`VITE_ADMIN_URL is not a valid address (${env.adminUrl}); the admin stays at #/admin`, err)
    return ''
  }
})()

/** True on the admin's own host, where every page is the admin. */
function isAdminHost(): boolean {
  return adminOrigin !== '' && window.location.origin === adminOrigin
}

/** True when this page is a plain browser tab on the admin route (or the admin host). */
export function isBrowserAdminRoute(): boolean {
  return !isInsideTelegram() && (isAdminHost() || isAdminHash(window.location.hash))
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener('hashchange', onChange)
  return () => window.removeEventListener('hashchange', onChange)
}

/** Follows the address bar, so typing #/admin (or leaving it) switches modes without a reload. */
export function useBrowserAdminRoute(): boolean {
  return useSyncExternalStore(subscribe, isBrowserAdminRoute, () => false)
}

/** Where a computer opens the admin, shown on the Telegram locked screen. */
export function desktopAdminUrl(): string {
  if (adminOrigin) return `${adminOrigin}/`
  return `${window.location.origin}${window.location.pathname}#/admin`
}

/** The admin host to forward to when the desktop admin was opened somewhere else, else null. */
export function movedAdminUrl(): string | null {
  return adminOrigin && !isAdminHost() ? `${adminOrigin}/` : null
}
