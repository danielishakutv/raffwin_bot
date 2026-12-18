/**
 * The player's session on the web (docs/WEB-APP-SPEC.md 1.2, 5.1 and 8.1.4).
 *
 * - The access token (15 minutes) lives in memory only.
 * - The refresh token lives in the httpOnly cookie rw_rt, which no script can
 *   read. Refresh and logout send it with credentials 'same-origin' and the
 *   header X-Raffwin: 1, which a cross-site form cannot set.
 * - A localStorage flag (raffwin.signed_in) says whether a refresh is worth
 *   trying, so a visitor who never signed in costs no request at all.
 * - Refreshes are single-flight inside the tab, and across tabs (and an
 *   installed PWA next to a browser tab) they queue on the Web Lock
 *   'raffwin-refresh', so two tabs never present the same cookie at once.
 *   Browsers without Web Locks fall back to the in-tab single flight; the
 *   server's 30 second rotation grace covers the rare race that is left.
 * - Only 401 AUTH_INVALID or AUTH_EXPIRED from refresh ends the session. A
 *   network error, a 429, a 403 or a 5xx keeps the flag: the store shows the
 *   offline banner and retries with back-off.
 */
import { CSRF_HEADER, CSRF_HEADER_VALUE, isApiErrorCode, SIGNED_IN_FLAG, type ApiErrorBody, type AuthSession } from '@raffwin/shared'
import { env } from '@/services/env'
import { ApiError } from './errors'
import { localExpiry } from './tokenExpiry'

/** A request that has not answered in this long is given up on, so a button never spins for ever */
const REQUEST_TIMEOUT_MS = 20_000
/** Renew an access token this long before it runs out */
const RENEW_MARGIN_MS = 15_000
const REFRESH_LOCK = 'raffwin-refresh'

/** expiresAt is on this device's clock (tokenExpiry.ts), never the server's */
let access: { token: string; expiresAt: number } | null = null
let renewing: Promise<string> | null = null

/* Session ended (refresh refused) ----------------------------------------------- */

const endedListeners = new Set<() => void>()

/**
 * Called when the server refuses the session (refresh answered AUTH_INVALID or
 * AUTH_EXPIRED). The store listens and goes to the signed-out state. Not called
 * for a sign-out the player asked for.
 */
export function onSessionEnded(listener: () => void): () => void {
  endedListeners.add(listener)
  return () => endedListeners.delete(listener)
}

function sessionEnded(): void {
  clearSession()
  for (const listener of endedListeners) {
    try {
      listener()
    } catch (error) {
      console.error('[session] a session-ended listener failed', error)
    }
  }
}

/* The signed-in flag ------------------------------------------------------------- */

/** true or false from storage; null when storage cannot be read (blocked cookies or private mode) */
function readFlag(): boolean | null {
  try {
    return localStorage.getItem(SIGNED_IN_FLAG) === '1'
  } catch (error) {
    console.warn('[session] cannot read the signed-in flag; a refresh will be tried', error)
    return null
  }
}

function writeFlag(on: boolean): void {
  try {
    if (on) localStorage.setItem(SIGNED_IN_FLAG, '1')
    else localStorage.removeItem(SIGNED_IN_FLAG)
  } catch (error) {
    // Storage blocked: this tab still works; a reload will simply try a refresh
    console.warn('[session] cannot store the signed-in flag', error)
  }
}

/** Whether a refresh is worth trying: the flag is set, or storage could not say. */
export function refreshWorthTrying(): boolean {
  return access !== null || readFlag() !== false
}

/** True while this tab holds an access token (it may still need renewing) */
export function hasAccessToken(): boolean {
  return access !== null
}

/** Takes the session a sign-in route answered with. The refresh token came in the same response's Set-Cookie. */
export function adoptSession(session: AuthSession): void {
  access = { token: session.accessToken, expiresAt: localExpiry(session, Date.now()) }
  writeFlag(true)
}

/** Forgets the session in this browser (the cookie itself can only be cleared by the server) */
export function clearSession(): void {
  access = null
  writeFlag(false)
}

/** The refusals that mean "this session is over", from refresh or from any authed route */
export function isSignedOutError(error: unknown): error is ApiError {
  return error instanceof ApiError && (error.code === 'AUTH_INVALID' || error.code === 'AUTH_EXPIRED')
}

/* Transport ---------------------------------------------------------------------- */

interface SendInit {
  method: string
  body?: unknown
  token?: string
}

async function send(path: string, init: SendInit): Promise<Response> {
  const headers = new Headers({ [CSRF_HEADER]: CSRF_HEADER_VALUE })
  if (init.body !== undefined) headers.set('content-type', 'application/json')
  if (init.token) headers.set('authorization', `Bearer ${init.token}`)
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    return await fetch(`${env.apiUrl}${path}`, {
      method: init.method,
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      // The refresh cookie travels on our own origin only (the API is under /api on the same host)
      credentials: 'same-origin',
      signal: controller.signal,
    })
  } catch (error) {
    if (controller.signal.aborted) {
      console.warn('[api] no answer in time', path)
      throw new ApiError('SERVER_ERROR', 'Raffle Win is taking too long to answer. Check your connection and try again.')
    }
    console.warn('[api] network error', path, error)
    throw new ApiError('SERVER_ERROR', 'Could not reach Raffle Win. Check your connection and try again.')
  } finally {
    window.clearTimeout(timer)
  }
}

async function parse<T>(res: Response): Promise<T> {
  if (res.status === 204) return undefined as T
  const text = await res.text()
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch (error) {
    console.warn('[api] unreadable reply', res.status, error)
    throw new ApiError('SERVER_ERROR', `Raffle Win sent an unreadable reply (HTTP ${res.status}). Please try again.`)
  }
  if (res.ok) return body as T
  const err = (body as Partial<ApiErrorBody> | null)?.error
  if (err && isApiErrorCode(err.code)) {
    throw new ApiError(err.code, err.message, { fields: err.fields, requestId: err.requestId })
  }
  throw new ApiError('SERVER_ERROR', `Raffle Win had a problem (HTTP ${res.status}). Please try again.`)
}

/* Refresh ------------------------------------------------------------------------ */

async function refreshNow(): Promise<string> {
  const run = async (): Promise<string> => {
    const session = await parse<AuthSession>(await send('/v1/auth/refresh', { method: 'POST' }))
    adoptSession(session)
    return session.accessToken
  }
  try {
    // Across tabs: one refresh at a time, each with the cookie the previous one left
    if (typeof navigator !== 'undefined' && navigator.locks?.request) {
      return await navigator.locks.request(REFRESH_LOCK, run)
    }
    return await run()
  } catch (error) {
    if (isSignedOutError(error)) {
      console.info('[session] refresh refused; signed out', error.code)
      sessionEnded()
    }
    throw error
  }
}

/** Renews the access token now (single flight in this tab). Throws ApiError; AUTH_* means signed out. */
export function refreshSession(): Promise<string> {
  if (!renewing) {
    renewing = refreshNow().finally(() => {
      renewing = null
    })
  }
  return renewing
}

/** A usable access token, renewing it first when it is close to running out. */
async function ensureAccess(): Promise<string> {
  if (access && access.expiresAt - Date.now() > RENEW_MARGIN_MS) return access.token
  if (!refreshWorthTrying()) throw new ApiError('AUTH_INVALID', 'Sign in to continue.')
  return refreshSession()
}

/* Requests ----------------------------------------------------------------------- */

/** An authenticated JSON request. A refused token is renewed once and the request retried once. */
export async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const token = await ensureAccess()
  try {
    return await parse<T>(await send(path, { method, body, token }))
  } catch (error) {
    if (!isSignedOutError(error)) throw error
    // Another request in this tab may already have renewed it; only refresh when ours is still the current one
    const next = access && access.token !== token ? access.token : await refreshSession()
    try {
      return await parse<T>(await send(path, { method, body, token: next }))
    } catch (retryError) {
      // A brand-new token refused again: the account itself is no longer allowed in
      if (isSignedOutError(retryError)) sessionEnded()
      throw retryError
    }
  }
}

/**
 * A request without the access token: sign-up, sign-in, codes, reset, claim and
 * the public routes. A sign-in route's Set-Cookie still lands, because the
 * request is same-origin.
 */
export async function publicCall<T>(method: string, path: string, body?: unknown): Promise<T> {
  return parse<T>(await send(path, { method, body }))
}

/**
 * Signs out on the server (the cookie is revoked and cleared there), then
 * forgets the session here whatever the answer, so the player is never left
 * signed in on this device after pressing Sign out.
 */
export async function endSession(): Promise<void> {
  try {
    const token = access && access.expiresAt > Date.now() ? access.token : await refreshSession().catch((error: unknown) => {
      console.warn('[session] could not renew before signing out; signing out on this device only', error)
      return undefined
    })
    if (token) await parse<void>(await send('/v1/auth/logout', { method: 'POST', token }))
  } catch (error) {
    console.warn('[session] the server did not confirm the sign-out; signed out on this device', error)
  } finally {
    clearSession()
  }
}
