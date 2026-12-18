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
 * 3. A page opened inside Telegram carries Telegram's signed launch data
 *    (tgWebAppData). It is taken off the address the same way and held for the
 *    Telegram sign-in of legacy accounts (takeTelegramInitData). No Telegram
 *    script is loaded: the fragment is all the app needs. Telegram puts it in
 *    one of three places, all handled:
 *      #tgWebAppData=...                 (a button to the app's root)
 *      #/wallet?tgWebAppData=...         (a button to an old #/path link)
 *      #/wallet&tgWebAppData=...         (the same, in older Telegram apps)
 *    The signed data never reaches location.search: it would then be sent to
 *    the server (and its access log) on the next load.
 *
 * Holding initData here does not sign anyone in. The store only offers
 * "Continue as <name>?" when this browser has no session of its own (see
 * useAppStore.boot), because a link with someone else's initData can be
 * crafted and sent to anyone (login CSRF).
 */

/** What one address carries, worked out without touching the page (so it can be tested on its own) */
export interface LaunchAddress {
  /** The address to put in place of the current one (path, query, no fragment), or null to leave it */
  replaceWith: string | null
  /** The one-time token of #t=, or null */
  linkToken: string | null
  /** Telegram's signed launch data, or null */
  telegramInitData: string | null
}

/** Every parameter Telegram adds to a launch address starts with this */
const TELEGRAM_PARAM = /^tgWebApp/

const NOTHING: LaunchAddress = { replaceWith: null, linkToken: null, telegramInitData: null }

/**
 * Reads an address. `base` is the build's base path ("/" on every host).
 * Pure: it neither reads nor changes window.
 */
export function readLaunchAddress(href: string, base = '/'): LaunchAddress {
  const url = new URL(href)
  const { hash } = url
  if (!hash || hash === '#') return NOTHING
  const prefix = base.replace(/\/+$/, '')

  if (hash.startsWith('#/')) {
    // "#/wallet?x=1" or "#/wallet&tgWebAppData=..": the path ends at the first "?", else at the first "&"
    const inner = hash.slice(1)
    const cut = inner.includes('?') ? inner.indexOf('?') : inner.indexOf('&')
    const pathPart = cut === -1 ? inner : inner.slice(0, cut)
    const hashParams = new URLSearchParams(cut === -1 ? '' : inner.slice(cut + 1))
    const initData = hashParams.get('tgWebAppData')
    const query = new URLSearchParams(url.search)
    hashParams.forEach((value, key) => {
      if (!TELEGRAM_PARAM.test(key)) query.set(key, value)
    })
    dropTelegramParams(query)
    const path = new URL(pathPart, url.origin).pathname
    const search = query.toString()
    return { replaceWith: `${prefix}${path}${search ? `?${search}` : ''}`, linkToken: null, telegramInitData: initData || null }
  }

  const params = new URLSearchParams(hash.slice(1))
  const token = params.get('t')
  const initData = params.get('tgWebAppData')
  if (token === null && initData === null) return NOTHING
  // The secret leaves the address bar (and the history entry); the rest of the address stays
  const query = new URLSearchParams(url.search)
  dropTelegramParams(query)
  const search = query.toString()
  return {
    replaceWith: `${url.pathname}${search ? `?${search}` : ''}`,
    linkToken: token === null ? null : token.trim() || null,
    telegramInitData: initData || null,
  }
}

function dropTelegramParams(params: URLSearchParams): void {
  for (const key of [...params.keys()]) if (TELEGRAM_PARAM.test(key)) params.delete(key)
}

/**
 * The name Telegram's launch data carries ("@ada", or "Ada Obi" when there is
 * no username), for "Continue as <name>?". The data is signed by Telegram, so
 * a changed name would fail the server's check; this only reads it for display.
 * Null when the data holds no readable user.
 */
export function telegramNameOf(initData: string): string | null {
  try {
    const raw = new URLSearchParams(initData).get('user')
    if (!raw) return null
    const user = JSON.parse(raw) as { username?: unknown; first_name?: unknown; last_name?: unknown }
    if (typeof user.username === 'string' && user.username.trim()) return `@${user.username.trim()}`
    const full = [user.first_name, user.last_name].filter((p): p is string => typeof p === 'string' && p.trim() !== '').join(' ').trim()
    return full || null
  } catch (error) {
    console.warn('[launch] Telegram launch data has no readable user', error)
    return null
  }
}

let linkToken: string | null = null
let telegramInitData: string | null = null
let prepared = false

/** Runs once, before the first render. Safe to call again (does nothing). */
export function prepareLaunchUrl(): void {
  if (prepared || typeof window === 'undefined') return
  prepared = true
  const read = readLaunchAddress(window.location.href, import.meta.env.BASE_URL)
  linkToken = read.linkToken
  telegramInitData = read.telegramInitData
  if (read.replaceWith !== null) window.history.replaceState(window.history.state, '', read.replaceWith)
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

/** Telegram's launch data, once */
export function takeTelegramInitData(): string | null {
  const data = telegramInitData
  telegramInitData = null
  return data
}
