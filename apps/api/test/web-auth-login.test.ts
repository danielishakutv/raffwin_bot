/**
 * Sign-in with phone or email and a password (spec 1.4 and 8.1.5): one answer
 * for every refusal, and the lock per identifier (per IP hash and from
 * everywhere), counted whether or not the account exists.
 */
import { and, eq, gte } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { LOGIN_FAILED_MESSAGE, loginLockedMessage } from '@raffwin/shared'
import { securityEvents, users } from '../src/db/schema'
import { LOGIN_BUSY } from '../src/services/web-auth/login-lock'
import { webMember } from './fixtures'
import { nigerianPhone } from './helpers'
import { codeSentTo, enableCodeProviders, legacyAccount, newPassword, refreshCookieOf, uniqueEmail, webAuthApp } from './web-auth-helpers'

const app = await webAuthApp('wa_login')
const { http, db, ctx, sms, clock } = app
await enableCodeProviders(ctx)

const login = (identifier: string, password: string, ip?: string) => {
  const req = http.post('/v1/auth/login')
  if (ip) req.set('X-Forwarded-For', ip)
  return req.send({ identifier, password })
}

let ipSeq = 0
function ip(): string {
  ipSeq += 1
  return `10.20.${Math.floor(ipSeq / 250)}.${ipSeq % 250}`
}

describe('POST /v1/auth/login', () => {
  it('signs in with a phone (any common form) or an email, and sets the refresh cookie', async () => {
    const m = await webMember(app, { email: true })
    const byPhone = await login(`0${m.phone!.slice(4)}`, m.password)
    expect(byPhone.status, JSON.stringify(byPhone.body)).toBe(200)
    expect(byPhone.body).toEqual({ accessToken: expect.stringMatching(/^ey/), accessTokenExpiresAt: expect.any(Number) })
    expect(refreshCookieOf(byPhone)).toHaveLength(43)
    const byEmail = await login(m.email!.toUpperCase(), ` ${m.password} `)
    expect(byEmail.status).toBe(200)
    expect((await http.get('/v1/profile').set('authorization', `Bearer ${byEmail.body.accessToken}`)).body.id).toBe(m.userId)
  })

  it('answers every refusal the same way: wrong password, unknown account, no password yet', async () => {
    const m = await webMember(app)
    const legacy = await legacyAccount(ctx, { phone: nigerianPhone() })
    const answers = await Promise.all([login(m.phone!, 'not-the-password', ip()), login(nigerianPhone(), 'whatever-it-is', ip()), login(legacy.phone!, 'whatever-it-is', ip())])
    for (const res of answers) {
      expect(res.status).toBe(401)
      expect(res.body.error).toMatchObject({ code: 'LOGIN_FAILED', message: LOGIN_FAILED_MESSAGE })
      expect(Object.keys(res.body.error).sort()).toEqual(['code', 'message', 'requestId'])
    }
  })

  it('refuses a malformed identifier as a field error', async () => {
    const res = await login('12345', 'whatever-it-is')
    expect(res.status).toBe(400)
    expect(res.body.error.fields.identifier).toBeTruthy()
  })

  it('stores an identifier hash in the failure events, never the identifier', async () => {
    const since = new Date(ctx.now() - 1000)
    const phone = nigerianPhone()
    await login(phone, 'wrong-password-1', ip())
    const events = await db.select().from(securityEvents).where(and(eq(securityEvents.kind, 'login_failed'), gte(securityEvents.occurredAt, since)))
    expect(events.length).toBeGreaterThan(0)
    expect(JSON.stringify(events)).not.toContain(phone)
    expect(JSON.stringify(events)).not.toContain(phone.slice(4))
  })

  it('refuses a suspended account even with the right password', async () => {
    const m = await webMember(app)
    await db.update(users).set({ status: 'suspended' }).where(eq(users.id, m.userId))
    const res = await login(m.phone!, m.password)
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('ACCOUNT_SUSPENDED')
  })
})

describe('the sign-in lock (spec 8.1.5)', () => {
  it('5 failures from one IP lock that identifier for that IP for 15 minutes, right password or not', async () => {
    const m = await webMember(app)
    const a = ip()
    for (let i = 0; i < 4; i += 1) expect((await login(m.phone!, `wrong-${i}-password`, a)).body.error.message).toBe(LOGIN_FAILED_MESSAGE)
    const fifth = await login(m.phone!, 'wrong-5-password', a)
    expect(fifth.body.error).toMatchObject({ code: 'LOGIN_FAILED', message: loginLockedMessage(15) })

    const right = await login(m.phone!, m.password, a)
    expect(right.status).toBe(401)
    expect(right.body.error.message).toBe(loginLockedMessage(15))

    // Another connection is not locked out by this one
    expect((await login(m.phone!, m.password, ip())).status).toBe(200)
    // A lock never ends live sessions
    expect((await m.get('/v1/profile')).status).toBe(200)

    clock.advance(15 * 60 + 1)
    expect((await login(m.phone!, m.password, a)).status).toBe(200)
  })

  it('20 failures from everywhere in an hour lock the identifier for everyone', async () => {
    const m = await webMember(app, { phone: null, email: true })
    for (let i = 0; i < 20; i += 1) await login(m.email!, `wrong-${i}-password`, ip())
    const anyone = await login(m.email!, m.password, ip())
    expect(anyone.status).toBe(401)
    expect(anyone.body.error.message).toMatch(/^Those details are not right\. Try again in \d+ minutes?, or reset your password\.$/)
    clock.advance(15 * 60 + 1)
    expect((await login(m.email!, m.password, ip())).status).toBe(200)
  })

  it('locks an identifier with no account exactly the same way', async () => {
    const nobody = uniqueEmail('nobody')
    const a = ip()
    for (let i = 0; i < 5; i += 1) await login(nobody, `wrong-${i}-password`, a)
    const res = await login(nobody, 'another-password', a)
    expect(res.body.error).toMatchObject({ code: 'LOGIN_FAILED', message: loginLockedMessage(15) })
  })

  it('counts parallel guesses one by one', async () => {
    const m = await webMember(app)
    const a = ip()
    let locked = false
    for (let burst = 0; burst < 20 && !locked; burst += 1) {
      const guesses = await Promise.all(Array.from({ length: 8 }, (_, i) => login(m.phone!, `parallel-${burst}-${i}-guess`, a)))
      // A guess made while another on this identifier is being checked is refused unchecked (429, never queued)
      for (const g of guesses) expect(g.status === 401 || (g.status === 429 && g.body.error.message === LOGIN_BUSY), JSON.stringify(g.body)).toBe(true)
      locked = guesses.some((g) => g.status === 401 && g.body.error.message !== LOGIN_FAILED_MESSAGE)
    }
    // The 5th failure locks; nothing after it is even checked
    expect(locked).toBe(true)
    const failures = await db.select().from(securityEvents).where(eq(securityEvents.kind, 'login_failed'))
    expect(failures.filter((e) => e.userId === m.userId)).toHaveLength(5)
  })

  it('a password reset clears the lock', async () => {
    const m = await webMember(app)
    const a = ip()
    for (let i = 0; i < 5; i += 1) await login(m.phone!, `wrong-${i}-password`, a)
    expect((await login(m.phone!, m.password, a)).status).toBe(401)

    const start = await http.post('/v1/auth/reset/start').set('X-Forwarded-For', a).send({ identifier: m.phone })
    const code = await codeSentTo(sms, m.phone!)
    const password = newPassword()
    const done = await http.post('/v1/auth/reset/verify').set('X-Forwarded-For', a).send({ challengeId: start.body.challengeId, code, password })
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect((await login(m.phone!, password, a)).status).toBe(200)
  })
})
