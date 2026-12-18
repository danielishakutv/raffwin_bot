/**
 * What the address carried when the app was opened, read once in main.tsx
 * before the router mounts (docs/WEB-APP-SPEC.md 5.1 and 8.1.13).
 *
 * 1. Old links of the hash-router build (https://<app>/#/raffles/abc) become
 *    ordinary paths (/raffles/abc). Only fragments that start with "#/" are
 *    touched; anything before the "#" (?a=b) is kept.
 * 2. One-time links carry their token in the fragment, which never reaches a
 *    server or a log: https://<app>/claim#t=<token>, and the admin's reset link
 *    likewise. The token is taken off the address at once (history.replaceState)
 *    and held in memory for the screen that uses it (takeLinkToken).
 * 3. A page opened inside Telegram carries #tgWebAppData=... (the old Mini App
 *    button). It is taken off the address the same way and held for the
 *    Telegram sign-in of legacy accounts (takeTelegramInitData). No Telegram
 *    script is loaded: the fragment is all the app needs.
 */

let linkToken: string | null = null
let telegramInitData: string | null = null
let prepared = false

/** Runs once, before the first render. Safe to call again (does nothing). */
export function prepareLaunchUrl(): void {
  if (prepared || typeof window === 'undefined') return
  prepared = true
  const { hash } = window.location
  if (!hash || hash === '#') return

  if (hash.startsWith('#/')) {
    rewriteHashPath(hash)
    return
  }

  const params = new URLSearchParams(hash.slice(1))
  const token = params.get('t')
  const initData = params.get('tgWebAppData')
  if (token !== null) linkToken = token.trim() || null
  if (initData !== null) telegramInitData = initData || null
  if (token !== null || initData !== null) {
    // The secret leaves the address bar (and the history entry) before anything renders
    const url = new URL(window.location.href)
    url.hash = ''
    window.history.replaceState(window.history.state, '', url.pathname + url.search)
  }
}

/** "#/raffles/abc?x=1" on "/?y=2" becomes "/raffles/abc?y=2&x=1" */
function rewriteHashPath(hash: string): void {
  const inner = new URL(hash.slice(1), window.location.origin)
  const outer = new URLSearchParams(window.location.search)
  inner.searchParams.forEach((value, key) => outer.set(key, value))
  const base = import.meta.env.BASE_URL.replace(/\/+$/, '')
  const query = outer.toString()
  window.history.replaceState(window.history.state, '', `${base}${inner.pathname}${query ? `?${query}` : ''}`)
}

/** The one-time link token from #t=, once: the first caller gets it, later callers get null */
export function takeLinkToken(): string | null {
  const token = linkToken
  linkToken = null
  return token
}

/** Whether a #t= token is waiting (without using it up) */
export function hasLinkToken(): boolean {
  return linkToken !== null
}

/** Telegram's initData from #tgWebAppData, once */
export function takeTelegramInitData(): string | null {
  const data = telegramInitData
  telegramInitData = null
  return data
}

/** Whether the page was opened inside Telegram with initData still unused */
export function hasTelegramInitData(): boolean {
  return telegramInitData !== null
}
