/**
 * The admin session (docs/WEB-APP-SPEC.md 4.1, 5.5, 8.4). The admin is always
 * a normal browser page now: there is no Telegram ticket, no resume with
 * initData and no Telegram secure storage any more.
 *
 * Signing in: the three secrets (master password, username, password), then a
 * second step chosen by the server, strongest first: a code from the admin's
 * authenticator app (or a recovery code), a code by email, a code from the old
 * bot while it still runs, or setting up an authenticator right now.
 *
 * Where things live:
 *   the bearer token      memory, plus sessionStorage for this tab only, so a
 *                         refresh keeps the session and closing the tab ends it;
 *   a trusted browser     localStorage holds the device secret only, which on
 *                         its own opens nothing: the admin password goes with it.
 * Never localStorage for a token.
 */
import { create } from 'zustand'
import type { AdminLoginResponse, AdminMe, AdminResetInfo, AdminWebLoginChallenge } from '@raffwin/shared/admin-types'
import { isApiErrorCode, type ApiErrorBody } from '@raffwin/shared'
import { ApiError, errorMessage } from '@/api/errors'
import { env } from '@/services/env'
import { hasLinkToken, takeLinkToken } from '@/services/launch'

/** The three secrets of the first step (webLoginStartBody) */
type WebLoginStartBody = { master: string; username: string; password: string }

/** A sign-in answer; an enrolment during sign-in also carries the ten recovery codes, shown once */
type LoginAnswer = AdminLoginResponse

interface AdminSessionState {
  token: string | null
  expiresAt: number | null
  idleMinutes: number | null
  me: AdminMe | null
  /** What happens to this session on a refresh or when the tab closes */
  kept: string | null
  /** Why the admin is locked, shown on the sign-in form */
  error: string | null
  /** Recovery codes issued by an enrolment during sign-in: shown once, then dropped */
  recoveryCodes: string[] | null
  set: (s: Partial<Omit<AdminSessionState, 'set' | 'clear'>>) => void
  clear: (error?: string | null) => void
}

export const useAdminSession = create<AdminSessionState>((set) => ({
  token: null,
  expiresAt: null,
  idleMinutes: null,
  me: null,
  kept: null,
  error: null,
  recoveryCodes: null,
  set: (s) => set(s),
  clear: (error = null) => {
    forgetBrowser()
    set({ token: null, expiresAt: null, idleMinutes: null, me: null, kept: null, error, recoveryCodes: null })
  },
}))

/** Replaces the signed-in admin's own record (after /me/* answers with a fresh AdminMe) */
export function setMe(me: AdminMe): void {
  useAdminSession.getState().set({ me })
}

/* The browser session ----------------------------------------------------------- */

const WEB_KEY = 'raffwin_admin_web_session'
const KEPT = 'A refresh keeps you signed in; closing this tab locks the admin.'

function forgetBrowser(): void {
  try {
    sessionStorage.removeItem(WEB_KEY)
  } catch (error) {
    // Storage blocked: nothing was stored there either
    console.warn('[admin] could not remove the browser session', error)
  }
}

function keepBrowser(login: AdminLoginResponse): string {
  try {
    sessionStorage.setItem(WEB_KEY, JSON.stringify({ token: login.token, expiresAt: login.expiresAt, idleMinutes: login.idleMinutes }))
    return KEPT
  } catch (error) {
    console.warn('[admin] sessionStorage refused the browser session', error)
    return 'This browser blocks session storage, so a refresh locks the admin.'
  }
}

function accept(login: LoginAnswer, note: string | null): void {
  useAdminSession.getState().set({
    token: login.token,
    expiresAt: login.expiresAt,
    idleMinutes: login.idleMinutes,
    me: login.admin,
    error: null,
    recoveryCodes: login.recoveryCodes && login.recoveryCodes.length > 0 ? login.recoveryCodes : null,
    kept: [keepBrowser(login), note].filter(Boolean).join(' '),
  })
}

/** POST /auth/web/start: the three secrets. The answer names the second step. */
export async function webLoginStart(body: WebLoginStartBody): Promise<AdminWebLoginChallenge> {
  return postOpen<AdminWebLoginChallenge>('/auth/web/start', body)
}

/** The second step: the 6 digits (authenticator, email, bot or a new authenticator), or a recovery code */
export type SecondStepAnswer = { code: string } | { recoveryCode: string }

/** POST /auth/web/verify. On success the admin is unlocked in this tab (and this browser trusted, if asked). */
export async function webLoginVerify(challengeId: string, answer: SecondStepAnswer, rememberDevice: boolean): Promise<void> {
  const login = await postOpen<LoginAnswer>('/auth/web/verify', { challengeId, ...answer, rememberDevice })
  const trusted = login.deviceToken ? keepBrowserDevice(login.deviceToken, login.admin.name) : null
  accept(login, trusted)
}

/** The recovery codes of an enrolment have been saved: stop showing them */
export function dropRecoveryCodes(): void {
  useAdminSession.getState().set({ recoveryCodes: null })
}

/* Trusted browser ------------------------------------------------------------------ */

const WEB_DEVICE_KEY = 'raffwin_admin_device_web'

export interface BrowserDevice {
  token: string
  /** The admin's name, to greet them on the short sign-in */
  name: string
}

/** The trusted-device secret this browser holds, if any. */
export function browserDevice(): BrowserDevice | null {
  try {
    const raw = localStorage.getItem(WEB_DEVICE_KEY)
    if (!raw) return null
    const v = JSON.parse(raw) as Partial<BrowserDevice>
    return typeof v.token === 'string' && typeof v.name === 'string' ? { token: v.token, name: v.name } : null
  } catch (error) {
    console.warn('[admin] could not read the trusted browser', error)
    return null
  }
}

export function forgetBrowserDevice(): void {
  try {
    localStorage.removeItem(WEB_DEVICE_KEY)
  } catch (error) {
    console.warn('[admin] could not forget the trusted browser', error)
  }
}

function keepBrowserDevice(token: string, name: string): string {
  try {
    localStorage.setItem(WEB_DEVICE_KEY, JSON.stringify({ token, name }))
    return 'This browser is trusted: next time only your password is asked.'
  } catch (error) {
    console.warn('[admin] localStorage refused the trusted browser', error)
    return 'This browser blocks storage, so it cannot be trusted; the full sign-in stays.'
  }
}

/** POST /auth/device/browser: this trusted browser + the admin password. A refusal that ends the trust forgets it here too. */
export async function browserDeviceSignIn(password: string): Promise<void> {
  const device = browserDevice()
  if (!device) throw new ApiError('AUTH_INVALID', 'This browser is not trusted. Use the full sign-in.')
  try {
    const login = await postOpen<LoginAnswer>('/auth/device/browser', { deviceToken: device.token, password })
    accept(login, null)
  } catch (error) {
    // "Wrong password, N tries left" keeps the trust; anything else from the API means it is gone
    if (error instanceof ApiError && error.code === 'AUTH_INVALID' && !/tries? left/.test(error.message)) forgetBrowserDevice()
    throw error
  }
}

/**
 * The Telegram trusted device is gone with the Mini App. Kept so older callers
 * compile: there is never a Telegram device to use.
 */
export async function hasTrustedDevice(): Promise<boolean> {
  return false
}

/** See hasTrustedDevice: always false, nothing is sent */
export async function signInWithDevice(): Promise<boolean> {
  return false
}

/** The Telegram resume is gone (spec 5.5: always browser mode). Always false. */
export async function resumeStored(): Promise<boolean> {
  return false
}

/** The bot's ?admin_ticket= link is no longer offered (spec 4.1). Always false. */
export async function unlockFromUrl(): Promise<boolean> {
  return false
}

/* Requests ------------------------------------------------------------------------- */

/**
 * How long an admin request may take before it is given up on, so a button
 * never spins for ever (the player client does the same, at 20 s). Admin work
 * can be heavier (resets, bulk changes), so the limit sits just past the
 * proxy's own 30 s (ProxyPass timeout=30 in the vhost): a slow request then
 * ends with the proxy's answer, and a hung one still ends. Downloads and photo
 * uploads move more bytes, so they get longer.
 */
const ADMIN_TIMEOUT_MS = 35_000
const ADMIN_TRANSFER_TIMEOUT_MS = 120_000

/**
 * fetch, then `read` the answer, all within `ms`. A request that runs out of
 * time says so in words, separately from one that never reached the server:
 * after a timeout the server may still have done it, which matters for sends.
 */
async function timed<T>(path: string, init: RequestInit, ms: number, read: (res: Response) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), ms)
  try {
    let res: Response
    try {
      res = await fetch(`${env.apiUrl}/admin/v1${path}`, { ...init, signal: controller.signal })
    } catch (error) {
      if (controller.signal.aborted) throw timedOut(path)
      console.warn('[admin] network error', path, error)
      throw new ApiError('SERVER_ERROR', 'Could not reach Raffle Win. Check the connection and try again.')
    }
    try {
      return await read(res)
    } catch (error) {
      if (controller.signal.aborted && !(error instanceof ApiError)) throw timedOut(path)
      throw error
    }
  } finally {
    window.clearTimeout(timer)
  }
}

function timedOut(path: string): ApiError {
  console.warn('[admin] no answer in time', path)
  return new ApiError('SERVER_ERROR', 'Raffle Win took too long to answer. It may still have done it: check before trying again.')
}

/** Unauthenticated POST (sign-in and reset steps): errors are thrown for the form, the session is not touched. */
async function postOpen<T>(path: string, body: unknown): Promise<T> {
  return timed(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, ADMIN_TIMEOUT_MS, (res) => parse<T>(res))
}

/**
 * Browser tab refreshed: a stored session carries on if the API still accepts
 * it (GET /me). Never rejects; returns true when the admin is unlocked.
 */
export async function resumeBrowser(): Promise<boolean> {
  let raw: string | null
  try {
    raw = sessionStorage.getItem(WEB_KEY)
  } catch (error) {
    console.warn('[admin] could not read the browser session', error)
    return false
  }
  if (!raw) return false
  let stored: { token?: unknown; expiresAt?: unknown; idleMinutes?: unknown }
  try {
    stored = JSON.parse(raw) as typeof stored
  } catch (error) {
    console.warn('[admin] browser session unreadable; removing it', error)
    forgetBrowser()
    return false
  }
  if (typeof stored.token !== 'string' || typeof stored.expiresAt !== 'number' || stored.expiresAt <= Date.now()) {
    forgetBrowser()
    return false
  }
  const idleMinutes = typeof stored.idleMinutes === 'number' ? stored.idleMinutes : null
  useAdminSession.getState().set({ token: stored.token, expiresAt: stored.expiresAt, idleMinutes, error: null })
  try {
    const me = await adminCall<AdminMe>('GET', '/me')
    useAdminSession.getState().set({ me, kept: KEPT })
    return true
  } catch (error) {
    // A 401 already cleared the session with its reason; anything else is shown on the sign-in form
    if (!(error instanceof ApiError && error.code === 'AUTH_INVALID')) {
      console.warn('[admin] could not resume the browser session', error)
      useAdminSession.getState().set({ token: null, me: null, error: errorMessage(error) })
    }
    return false
  }
}

async function parse<T>(res: Response): Promise<T> {
  if (res.status === 204) return undefined as T
  let body: unknown = null
  try {
    body = await res.json()
  } catch (error) {
    // Ran out of time while the body was arriving: not an answer at all (timed() reports it)
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    // Not JSON (a proxy page, an empty body): classified below by the status
    if (res.ok) console.warn('[admin] the admin API answered without JSON', res.status, error)
  }
  if (res.ok) return body as T
  const err = (body as Partial<ApiErrorBody> | null)?.error
  if (err && isApiErrorCode(err.code)) throw new ApiError(err.code, err.message, { fields: err.fields, requestId: err.requestId })
  if (res.status === 404) throw new ApiError('NOT_FOUND', 'This server does not have that part of the admin yet.')
  throw new ApiError('SERVER_ERROR', `The admin API had a problem (HTTP ${res.status}).`)
}

/* Forgotten password: a one-time link by email (spec 4.1, 8.1.13) ------------------ *
 * The link is <admin>/reset#t=<token>. services/launch.ts takes the #t= part off
 * the address before anything renders; this takes it from there.                    */

let pendingReset: string | null = null

/** The reset page's own path: /reset on the admin host, /admin/reset on the player host */
function isResetPath(pathname: string): boolean {
  return /^(?:\/admin)?\/reset\/?$/.test(pathname)
}

/**
 * True when this page was opened from a reset link: the token moves into
 * memory and the address becomes the admin's home, so a refresh shows the
 * sign-in rather than a reset page with no token.
 */
export function takeResetFromUrl(): boolean {
  const { pathname } = window.location
  if (!isResetPath(pathname)) return false
  if (hasLinkToken()) pendingReset = takeLinkToken()
  window.history.replaceState(window.history.state, '', pathname.startsWith('/admin') ? '/admin' : '/')
  // A /reset address without a token still opens the reset page, which says the link is incomplete
  return true
}

export const hasPendingReset = () => pendingReset !== null

/** POST /auth/reset/request: always answered the same way, whether or not the username exists */
export async function requestReset(username: string): Promise<void> {
  await postOpen<unknown>('/auth/reset/request', { username })
}

/** POST /auth/reset/check: who the link is for, and whether an authenticator code is needed */
export async function checkReset(): Promise<AdminResetInfo> {
  if (!pendingReset) throw new ApiError('AUTH_INVALID', 'This reset link is incomplete. Open it again from the email, or ask for a new one.')
  return postOpen<AdminResetInfo>('/auth/reset/check', { token: pendingReset })
}

/** POST /auth/reset/complete: the new password(s), with an authenticator or recovery code when the account has one */
export async function completeReset(body: { password?: string; master?: string; totp?: string; recoveryCode?: string }): Promise<{ passwordChanged: boolean; masterChanged: boolean }> {
  if (!pendingReset) throw new ApiError('AUTH_INVALID', 'This reset link is incomplete. Open it again from the email, or ask for a new one.')
  const done = await postOpen<{ passwordChanged: boolean; masterChanged: boolean }>('/auth/reset/complete', { token: pendingReset, ...body })
  pendingReset = null
  return done
}

/* Signed-in requests --------------------------------------------------------------- */

/** An authenticated admin request; a 401 ends the session with the reason shown. */
export async function adminCall<T>(method: string, path: string, body?: unknown): Promise<T> {
  return send<T>(method, path, body !== undefined ? { type: 'application/json', data: JSON.stringify(body) } : undefined)
}

/** Sends a file as the raw request body (raffle photos: POST /media). */
export async function adminUpload<T>(path: string, file: Blob): Promise<T> {
  return send<T>('POST', path, { type: file.type, data: file })
}

/** POST JSON, get a file back (POST /media/fetch returns the image from a link). */
export async function adminFetchBlob(path: string, body: unknown): Promise<Blob> {
  return send<Blob>('POST', path, { type: 'application/json', data: JSON.stringify(body) }, true)
}

/**
 * GET a file (the CSV exports) and save it. A plain link cannot carry the
 * bearer token, so the file is fetched here and handed to the browser.
 */
export async function adminDownload(path: string, filename: string): Promise<void> {
  const blob = await send<Blob>('GET', path, undefined, true)
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  // Give the browser a moment to start the download before the address is released
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

async function send<T>(method: string, path: string, body?: { type: string; data: BodyInit }, asBlob = false): Promise<T> {
  const { token } = useAdminSession.getState()
  if (!token) throw new ApiError('AUTH_INVALID', 'The admin is locked. Sign in again.')
  const bulky = asBlob || (body !== undefined && body.type !== 'application/json')
  try {
    return await timed(
      path,
      { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': body.type } : {}) }, body: body?.data },
      bulky ? ADMIN_TRANSFER_TIMEOUT_MS : ADMIN_TIMEOUT_MS,
      async (res) => (asBlob && res.ok ? ((await res.blob()) as T) : parse<T>(res)),
    )
  } catch (error) {
    if (error instanceof ApiError && error.code === 'AUTH_INVALID') useAdminSession.getState().clear(error.message)
    // The third "Not now" was used: only My account works until an authenticator is set up (spec 8.4.4)
    if (error instanceof ApiError && error.code === 'TOTP_REQUIRED') {
      const { me } = useAdminSession.getState()
      if (me && !me.protect.mustEnrol) setMe({ ...me, protect: { ...me.protect, show: true, mustEnrol: true } })
    }
    throw error
  }
}
