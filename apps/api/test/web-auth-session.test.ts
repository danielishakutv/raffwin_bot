/**
 * Keeping a session (spec 1.2, 8.1.2 to 8.1.4): the rw_rt cookie and its
 * attributes, the header and Origin checks on the cookie routes, rotation
 * (a lost response, the 30 second grace, theft), sign-out, the device list
 * and the password change that ends the other devices.
 */
import { randomUUID } from 'node:crypto'
import { and, eq, gte } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { securityEvents, sessions } from '../src/db/schema'
import { sha256Hex } from '../src/lib/crypto'
import { createSession } from '../src/services/auth'
import { webMember } from './fixtures'
import { nigerianPhone, testApp } from './helpers'
import { legacyAccount, newPassword, refreshCookieOf, setCookieLine, webAuthApp, withCookie } from './web-auth-helpers'

const PUBLIC_APP_URL = 'https://play.example.com'
const app = await webAuthApp('wa_session', { PUBLIC_APP_URL })
const { http, db, ctx, clock } = app
const prod = testApp({ NODE_ENV: 'production', PUBLIC_APP_URL }, { schema: app.schema })

const ANDROID_CHROME = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'

async function signIn(m: { phone: string | null; password: string }, ua = 'vitest', h = http) {
  const res = await h.post('/v1/auth/login').set('User-Agent', ua).send({ identifier: m.phone, password: m.password })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return { access: res.body.accessToken as string, cookie: refreshCookieOf(res)!, res }
}

const refresh = (token: string | null, extra: Record<string, string> = {}) => withCookie(http.post('/v1/auth/refresh'), token, extra)
const profile = (access: string) => http.get('/v1/profile').set('authorization', `Bearer ${access}`)
const sessionOf = async (token: string) => (await db.select().from(sessions).where(eq(sessions.refreshTokenHash, sha256Hex(token))))[0]!

describe('the refresh cookie', () => {
  it('is HttpOnly, SameSite=Strict, Path=/ and lasts the refresh lifetime; never in the body', async () => {
    const m = await webMember(app)
    const { res } = await signIn(m)
    expect(res.body).not.toHaveProperty('refreshToken')
    const line = setCookieLine(res)!
    expect(line).toMatch(/^rw_rt=[A-Za-z0-9_-]{43}; Max-Age=\d+; Path=\/; HttpOnly; SameSite=Strict$/)
    // 30 days, less the moment the request took
    const maxAge = Number(/Max-Age=(\d+)/.exec(line)![1])
    expect(maxAge).toBeGreaterThan(30 * 86_400 - 10)
    expect(maxAge).toBeLessThanOrEqual(30 * 86_400)
  })

  it('is Secure in production', async () => {
    const m = await webMember(app)
    const { res } = await signIn(m, 'vitest', prod.http)
    expect(setCookieLine(res)).toMatch(/; HttpOnly; SameSite=Strict; Secure$/)
  })

  it('reads the token from the cookie only, and clears a cookie it refuses', async () => {
    const m = await webMember(app)
    const { cookie } = await signIn(m)
    const fromBody = await withCookie(http.post('/v1/auth/refresh'), null).send({ refreshToken: cookie })
    expect(fromBody.status).toBe(401)
    expect(setCookieLine(fromBody)).toMatch(/^rw_rt=; Max-Age=0;/)

    const unknown = await refresh('y'.repeat(43))
    expect(unknown.status).toBe(401)
    expect(setCookieLine(unknown)).toMatch(/^rw_rt=; Max-Age=0;/)

    const ok = await refresh(cookie)
    expect(ok.status).toBe(200)
    expect(ok.body).toEqual({ accessToken: expect.stringMatching(/^ey/), accessTokenExpiresAt: expect.any(Number) })
    expect(refreshCookieOf(ok)).not.toBe(cookie)
  })
})

describe('the header and Origin checks (spec 8.1.2)', () => {
  it('refuses a refresh without X-Raffwin: 1 and records it', async () => {
    const m = await webMember(app)
    const { cookie } = await signIn(m)
    const since = new Date(ctx.now() - 1000)
    const res = await http.post('/v1/auth/refresh').set('Cookie', `rw_rt=${cookie}`)
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('FORBIDDEN')
    const wrongValue = await http.post('/v1/auth/refresh').set('X-Raffwin', 'yes').set('Cookie', `rw_rt=${cookie}`)
    expect(wrongValue.status).toBe(403)
    const events = await db.select().from(securityEvents).where(and(eq(securityEvents.kind, 'csrf_refused'), gte(securityEvents.occurredAt, since)))
    expect(events.length).toBeGreaterThanOrEqual(2)
    // The refused request did not use the token
    expect((await refresh(cookie)).status).toBe(200)
  })

  it('refuses an Origin that is not ours, and accepts ours', async () => {
    const m = await webMember(app)
    let { cookie } = await signIn(m)
    expect((await refresh(cookie, { Origin: 'https://evil.example.net' })).status).toBe(403)
    expect((await http.post('/v1/auth/logout').set('X-Raffwin', '1').set('Origin', 'https://evil.example.net').set('Cookie', `rw_rt=${cookie}`)).status).toBe(403)

    for (const origin of [PUBLIC_APP_URL, 'http://localhost:5173']) {
      const res = await refresh(cookie, { Origin: origin })
      expect(res.status, origin).toBe(200)
      cookie = refreshCookieOf(res)!
    }
    // The site the API is served from
    const sameHost = await refresh(cookie, { Origin: 'https://raffle.example.org', Host: 'raffle.example.org' })
    expect(sameHost.status).toBe(200)
  })
})

describe('rotation (spec 8.1.3)', () => {
  it('a lost response: the old token again, before its successor was used, rotates once more', async () => {
    const m = await webMember(app)
    const { cookie: a } = await signIn(m)
    const first = await refresh(a)
    const b = refreshCookieOf(first)!
    const again = await refresh(a)
    expect(again.status).toBe(200)
    const c = refreshCookieOf(again)!
    expect(c).not.toBe(b)
    expect(await sessionOf(b)).toMatchObject({ revokedReason: 'lost_response' })
    expect((await profile(again.body.accessToken)).status).toBe(200)
    expect((await refresh(c)).status).toBe(200)
  })

  it('within 30 seconds of a used rotation: an access token, no new cookie, nothing revoked', async () => {
    const m = await webMember(app)
    const { cookie: a } = await signIn(m)
    const first = await refresh(a)
    const b = refreshCookieOf(first)!
    expect((await profile(first.body.accessToken)).status).toBe(200)

    clock.advance(10)
    const tab2 = await refresh(a)
    expect(tab2.status).toBe(200)
    expect(setCookieLine(tab2)).toBeNull()
    expect((await profile(tab2.body.accessToken)).status).toBe(200)
    expect((await sessionOf(b)).revokedAt).toBeNull()
    expect((await refresh(b)).status).toBe(200)
  })

  it('after 30 seconds, the old token again is theft: the whole family ends', async () => {
    const m = await webMember(app)
    const { cookie: a } = await signIn(m)
    const first = await refresh(a)
    const b = refreshCookieOf(first)!
    expect((await profile(first.body.accessToken)).status).toBe(200)

    clock.advance(31)
    const replay = await refresh(a)
    expect(replay.status).toBe(401)
    expect(setCookieLine(replay)).toMatch(/^rw_rt=; Max-Age=0;/)
    expect((await refresh(b)).status).toBe(401)
    expect((await profile(first.body.accessToken)).status).toBe(401)
    expect(await sessionOf(b)).toMatchObject({ revokedReason: 'reuse_detected' })
  })
})

describe('POST /v1/auth/logout', () => {
  it('ends the cookie session and clears the cookie; the other devices stay', async () => {
    const m = await webMember(app)
    const here = await signIn(m)
    const there = await signIn(m)
    const res = await withCookie(http.post('/v1/auth/logout'), here.cookie)
    expect(res.status).toBe(204)
    expect(setCookieLine(res)).toMatch(/^rw_rt=; Max-Age=0;/)
    expect((await refresh(here.cookie)).status).toBe(401)
    expect((await profile(here.access)).status).toBe(401)
    expect((await profile(there.access)).status).toBe(200)
  })

  it('ends the bearer session too, and answers 204 with nothing to end', async () => {
    const m = await webMember(app)
    const s = await signIn(m)
    const res = await withCookie(http.post('/v1/auth/logout'), null, { authorization: `Bearer ${s.access}` })
    expect(res.status).toBe(204)
    expect((await profile(s.access)).status).toBe(401)
    expect((await withCookie(http.post('/v1/auth/logout'), null)).status).toBe(204)
    expect((await withCookie(http.post('/v1/auth/logout'), 'z'.repeat(43))).status).toBe(204)
  })
})

describe('/v1/account/sessions', () => {
  it('lists the live devices with a label, the current one marked, newest use first', async () => {
    const m = await webMember(app)
    const phone = await signIn(m, ANDROID_CHROME)
    const desk = await signIn(m, 'vitest')
    expect((await profile(phone.access)).status).toBe(200)
    const list = await http.get('/v1/account/sessions').set('authorization', `Bearer ${desk.access}`)
    expect(list.status).toBe(200)
    const labels = list.body.map((s: { deviceLabel: string | null }) => s.deviceLabel)
    expect(labels).toContain('Chrome on Android')
    const current = list.body.filter((s: { current: boolean }) => s.current)
    expect(current).toHaveLength(1)
    expect(Object.keys(list.body[0]).sort()).toEqual(['createdAt', 'current', 'deviceLabel', 'id', 'lastUsedAt'])
    expect(JSON.stringify(list.body)).not.toMatch(/refresh|hash/i)
  })

  it('a refreshed device keeps the time it first signed in', async () => {
    const m = await webMember(app)
    const s = await signIn(m)
    const signedInAt = (await sessionOf(s.cookie)).createdAt.toISOString()
    clock.advance(120)
    const r = await refresh(s.cookie)
    const list = await http.get('/v1/account/sessions').set('authorization', `Bearer ${r.body.accessToken}`)
    const mine = list.body.find((x: { current: boolean }) => x.current)
    expect(mine.createdAt).toBe(signedInAt)
  })

  it('ends another device of mine, and only mine', async () => {
    const m = await webMember(app)
    const other = await webMember(app)
    const here = await signIn(m)
    const there = await signIn(m, ANDROID_CHROME)
    const thereId = (await sessionOf(there.cookie)).id
    const res = await http.post(`/v1/account/sessions/${thereId}/revoke`).set('authorization', `Bearer ${here.access}`)
    expect(res.status).toBe(204)
    expect((await profile(there.access)).status).toBe(401)
    expect((await refresh(there.cookie)).status).toBe(401)
    expect((await profile(here.access)).status).toBe(200)

    const otherSession = await signIn(other)
    const foreign = await http.post(`/v1/account/sessions/${(await sessionOf(otherSession.cookie)).id}/revoke`).set('authorization', `Bearer ${here.access}`)
    expect(foreign.status).toBe(404)
    expect((await profile(otherSession.access)).status).toBe(200)
    expect((await http.post('/v1/account/sessions/not-a-uuid/revoke').set('authorization', `Bearer ${here.access}`)).status).toBe(404)
  })
})

describe('POST /v1/account/password', () => {
  it('needs the current password, keeps this device and ends the others', async () => {
    const m = await webMember(app)
    const here = await signIn(m)
    const there = await signIn(m)
    const bearer = `Bearer ${here.access}`

    const wrong = await http.post('/v1/account/password').set('authorization', bearer).send({ current: 'not-my-password', next: newPassword() })
    expect(wrong.status).toBe(400)
    expect(wrong.body.error.fields.current).toBeTruthy()

    const next = newPassword()
    const ok = await http.post('/v1/account/password').set('authorization', bearer).send({ current: m.password, next })
    expect(ok.status, JSON.stringify(ok.body)).toBe(204)
    expect((await profile(here.access)).status).toBe(200)
    expect((await refresh(here.cookie)).status).toBe(200)
    expect((await profile(there.access)).status).toBe(401)
    expect(await sessionOf(there.cookie)).toMatchObject({ revokedReason: 'password_changed' })
    expect((await http.post('/v1/auth/login').send({ identifier: m.phone, password: next })).status).toBe(200)
    expect((await http.post('/v1/auth/login').send({ identifier: m.phone, password: m.password })).status).toBe(401)
  })

  it('keeps the password rules: not the same, not the phone', async () => {
    const m = await webMember(app)
    const bearer = `Bearer ${m.accessToken}`
    const same = await http.post('/v1/account/password').set('authorization', bearer).send({ current: m.password, next: m.password })
    expect(same.status).toBe(400)
    expect(same.body.error.fields.next).toBeTruthy()
    const phone = await http.post('/v1/account/password').set('authorization', bearer).send({ current: m.password, next: m.phone })
    expect(phone.status).toBe(400)
    expect(phone.body.error.fields.next).toBeTruthy()
  })

  it('an account with no password yet is sent to set its first one', async () => {
    const legacy = await legacyAccount(ctx, { phone: nigerianPhone() })
    const s = await createSession(ctx, legacy.id, randomUUID(), { ipHash: null, userAgent: 'vitest', requestId: randomUUID(), route: 'test' })
    const res = await http.post('/v1/account/password').set('authorization', `Bearer ${s.accessToken}`).send({ current: 'anything-at-all', next: newPassword() })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('NOT_READY')
  })
})
