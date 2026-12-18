/**
 * Boot decisions of the store against a fake browser and a fake API:
 * Telegram launch data never replaces a session (carry-forward 7), is only
 * used after "Continue as <name>?", a phone clock that is wrong does not
 * rotate the session on every request (WEB-3), and a suspended account is not
 * retried for ever with no way out (WEB-4).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

class MemStorage {
  private m = new Map<string, string>()
  getItem(k: string) {
    return this.m.has(k) ? (this.m.get(k) as string) : null
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v))
  }
  removeItem(k: string) {
    this.m.delete(k)
  }
  clear() {
    this.m.clear()
  }
}

type Reply = { status?: number; body: unknown }
type Handler = (path: string, init: RequestInit) => Reply

const USER = encodeURIComponent(JSON.stringify({ id: 42, first_name: 'Ada', username: 'ada_o' }))
const INIT_DATA = `query_id=AAH&user=${USER}&auth_date=1766000000&hash=abc`
const PROFILE = { id: 'u1', username: 'player_1', hasPassword: true }

let calls: { path: string; method: string; body: unknown }[] = []
let timers: number[] = []

/** A fresh browser at `href`, optionally already signed in, with the API answering through `handler` */
async function freshApp(href: string, signedIn: boolean, handler: Handler) {
  vi.resetModules()
  calls = []
  timers = []
  const local = new MemStorage()
  if (signedIn) local.setItem('raffwin.signed_in', '1')
  const url = new URL(href)
  const win = {
    location: { href: url.href, hash: url.hash, pathname: url.pathname, search: url.search, origin: url.origin },
    history: {
      state: null,
      replaceState(_s: unknown, _t: string, next: string) {
        const u = new URL(next, url.origin)
        Object.assign(win.location, { href: u.href, hash: u.hash, pathname: u.pathname, search: u.search })
      },
    },
    localStorage: local,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    setTimeout: (_fn: () => void, ms: number) => {
      // The 20 s request timeout (session.ts) is cleared when the answer comes: never fired here.
      // Boot's retry timers are recorded, not run: a test decides what happens next.
      if (ms === 20_000) return 0
      timers.push(ms)
      return 0
    },
    clearTimeout: (id: number) => clearTimeout(id),
  }
  vi.stubGlobal('window', win)
  vi.stubGlobal('localStorage', local)
  vi.stubGlobal('sessionStorage', new MemStorage())
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit) => {
      const path = input.replace(/^\/api/, '')
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ path, method: init.method ?? 'GET', body })
      const reply = handler(path, init)
      return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 })
    }),
  )
  const { useAppStore } = await import('./useAppStore')
  return useAppStore
}

function session(serverNow = Date.now()) {
  return { accessToken: `t${calls.length}`, accessTokenExpiresAt: serverNow + 15 * 60_000 }
}

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Telegram launch data (carry-forward 7)', () => {
  it('keeps the session already on this browser and never posts the launch data', async () => {
    const store = await freshApp(`https://raffwin.com.ng/#tgWebAppData=${encodeURIComponent(INIT_DATA)}`, true, (path) => {
      if (path === '/v1/auth/refresh') return { body: session() }
      if (path === '/v1/bootstrap') return { body: { profile: PROFILE } }
      return { status: 500, body: null }
    })
    await store.getState().boot()
    expect(calls.map((c) => c.path)).toEqual(['/v1/auth/refresh', '/v1/bootstrap'])
    expect(store.getState().auth).toBe('signed_in')
    expect(store.getState().telegramOffer).toBeNull()
  })

  it('a browser with no session is asked "Continue as <name>?" and nothing is sent until the answer', async () => {
    const store = await freshApp(`https://raffwin.com.ng/#/wallet?tgWebAppData=${encodeURIComponent(INIT_DATA)}&tgWebAppVersion=8.0`, false, (path) => {
      if (path === '/v1/auth/telegram') return { body: { ...session(), needsPassword: true } }
      if (path === '/v1/bootstrap') return { body: { profile: { ...PROFILE, hasPassword: false } } }
      return { status: 500, body: null }
    })
    await store.getState().boot()
    expect(calls).toEqual([])
    expect(store.getState().auth).toBe('signed_out')
    expect(store.getState().telegramOffer).toEqual({ name: '@ada_o', refused: null })

    await store.getState().acceptTelegramSignIn()
    expect(calls.map((c) => c.path)).toEqual(['/v1/auth/telegram', '/v1/bootstrap'])
    expect(calls[0].body).toEqual({ initData: INIT_DATA })
    expect(store.getState().auth).toBe('signed_in')
    expect(store.getState().telegramOffer).toBeNull()
  })

  it('"Not me" forgets the launch data', async () => {
    const store = await freshApp(`https://raffwin.com.ng/#tgWebAppData=${encodeURIComponent(INIT_DATA)}`, false, () => ({ status: 500, body: null }))
    await store.getState().boot()
    store.getState().declineTelegramSignIn()
    expect(store.getState().telegramOffer).toBeNull()
    await store.getState().acceptTelegramSignIn()
    expect(calls).toEqual([])
  })

  it('a refusal stays on screen with its reason and reaches the sign-in page', async () => {
    const store = await freshApp(`https://raffwin.com.ng/#tgWebAppData=${encodeURIComponent(INIT_DATA)}`, false, () => ({
      status: 401,
      body: { error: { code: 'AUTH_INVALID', message: 'Create your Raffle Win account to continue.' } },
    }))
    await store.getState().boot()
    await store.getState().acceptTelegramSignIn()
    expect(store.getState().telegramOffer).toEqual({ name: '@ada_o', refused: 'Create your Raffle Win account to continue.' })
    expect(store.getState().authNotice).toBe('Create your Raffle Win account to continue.')
    expect(store.getState().auth).toBe('signed_out')
  })
})

describe('a phone clock that is wrong (WEB-3)', () => {
  it('20 minutes fast: five requests use one refresh, not five', async () => {
    const serverNow = () => Date.now() - 20 * 60_000
    const iat = () => Math.floor(serverNow() / 1000)
    const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    await freshApp('https://raffwin.com.ng/', true, (path) => {
      if (path === '/v1/auth/refresh') {
        const token = `${b64({ alg: 'HS256' })}.${b64({ sub: 'u', sid: 's', iat: iat(), exp: iat() + 900 })}.sig`
        return { body: { accessToken: token, accessTokenExpiresAt: (iat() + 900) * 1000 } }
      }
      return { body: { ok: true } }
    })
    const { call } = await import('@/api/session')
    for (let i = 0; i < 5; i++) await call('GET', '/v1/live')
    expect(calls.filter((c) => c.path === '/v1/auth/refresh')).toHaveLength(1)
  })
})

describe('boot refusals that will not cure themselves (WEB-4)', () => {
  it('a suspended account is not retried and may sign out', async () => {
    const store = await freshApp('https://raffwin.com.ng/', true, () => ({
      status: 403,
      body: { error: { code: 'ACCOUNT_SUSPENDED', message: 'This account is suspended.' } },
    }))
    await store.getState().boot()
    expect(store.getState().bootError).toBe('This account is suspended.')
    expect(store.getState().bootCanSignOut).toBe(true)
    expect(timers).toEqual([])
  })

  it('a 403 on the session request keeps retrying, and offers sign-out from the second one', async () => {
    const store = await freshApp('https://raffwin.com.ng/', true, () => ({
      status: 403,
      body: { error: { code: 'FORBIDDEN', message: 'This request was refused. Reload the page and try again.' } },
    }))
    await store.getState().boot()
    expect(store.getState().bootCanSignOut).toBe(false)
    await store.getState().boot()
    expect(store.getState().bootCanSignOut).toBe(true)
    expect(timers).toHaveLength(2)
  })

  it('a network failure never offers sign-out', async () => {
    const store = await freshApp('https://raffwin.com.ng/', true, () => ({ status: 502, body: null }))
    await store.getState().boot()
    await store.getState().boot()
    await store.getState().boot()
    expect(store.getState().bootCanSignOut).toBe(false)
    expect(timers).toHaveLength(3)
  })
})
