/**
 * Sign-up on the web (spec 1.3, 1.4, 8.1.6 to 8.1.8, 8.1.15): codes, the
 * account it creates, no enumeration, the code limits and devCode.
 * A schema of its own: the code limits and the provider settings are global.
 */
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { AUTH_MESSAGES, type Bootstrap } from '@raffwin/shared'
import { adminAlerts, authChallenges, notifications, outboundMessages, playerTags, securityEvents, users, userTags } from '../src/db/schema'
import { putSetting } from '../src/services/settings'
import { member, webMember } from './fixtures'
import { nigerianPhone, testApp } from './helpers'
import { codeSentTo, deliveriesSettled, enableCodeProviders, newPassword, refreshCookieOf, setCookieLine, uniqueEmail, webAuthApp, wrongCode } from './web-auth-helpers'

const APP_URL = 'https://play.example.com/'
const app = await webAuthApp('wa_signup', { PUBLIC_APP_URL: APP_URL })
const { http, db, ctx, sms, email, clock, schema } = app
await enableCodeProviders(ctx)

/** The same schema with nothing configured: the devCode path */
const bare = await webAuthApp('wa_signup_bare')
/** Production on the configured schema: codes go out, no devCode ever */
const prod = testApp({ NODE_ENV: 'production', PUBLIC_APP_URL: APP_URL }, { schema })
/** Production with nothing configured: NOT_READY */
const prodBare = testApp({ NODE_ENV: 'production' }, { schema: bare.schema })

const start = (body: Record<string, unknown>, h = http) => h.post('/v1/auth/signup/start').send({ fullName: 'Ada Obi', password: newPassword(), ...body })
const verify = (challengeId: string, code: string, h = http) => h.post('/v1/auth/signup/verify').send({ challengeId, code })

describe('sign-up by phone or email', () => {
  it('a phone sign-up sends a code and creates a complete account on verify', async () => {
    const [tag] = await db.insert(playerTags).values({ name: `Newcomers ${Date.now()}`, isDefault: true }).returning()
    const phone = nigerianPhone()
    const res = await start({ identifier: `0${phone.slice(4)}`, fullName: 'Ada Obi' })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body).toEqual({ challengeId: expect.any(String), channel: 'sms', sentTo: `+234 ${phone.slice(4, 7)} *** ${phone.slice(-4)}`, expiresAt: expect.any(Number), resendAt: expect.any(Number) })
    expect(res.body.expiresAt - ctx.now()).toBeGreaterThan(9 * 60_000)
    expect(res.body.resendAt - ctx.now()).toBeGreaterThan(50_000)

    const code = await codeSentTo(sms, phone)
    const done = await verify(res.body.challengeId, code)
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(done.body).toEqual({ accessToken: expect.stringMatching(/^ey/), accessTokenExpiresAt: expect.any(Number), claimed: false })
    expect(refreshCookieOf(done)).toHaveLength(43)

    const [row] = await db.select().from(users).where(eq(users.phone, phone))
    expect(row).toMatchObject({ telegramId: null, fullName: 'Ada Obi', signupChannel: 'phone', contactEmail: true, email: null, status: 'active' })
    expect(row!.username).toMatch(/^player_[a-z0-9]{6}$/)
    expect(row!.referralCode).toMatch(/^[2-9A-HJKMNP-Z]{8}$/)
    expect(row!.passwordHash).toMatch(/^\$argon2id\$/)
    expect(row!.phoneVerifiedAt).toBeInstanceOf(Date)
    expect(row!.signedUpAt).toBeInstanceOf(Date)
    expect(await db.select().from(userTags).where(and(eq(userTags.userId, row!.id), eq(userTags.tagId, tag!.id)))).toHaveLength(1)

    const boot = await http.get('/v1/bootstrap').set('authorization', `Bearer ${done.body.accessToken}`)
    expect(boot.status).toBe(200)
    expect((boot.body as Bootstrap).profile).toMatchObject({ phone, phoneVerified: true, hasPassword: true, signupChannel: 'phone', isAdmin: false, telegramId: null })
  })

  it('an email sign-up is stored lower-case and verified', async () => {
    const address = uniqueEmail('Mixed')
    const res = await start({ identifier: `  ${address.toUpperCase()} ` })
    expect(res.status).toBe(200)
    expect(res.body.channel).toBe('email')
    const code = await codeSentTo(email, address.toLowerCase())
    expect(email.last(address.toLowerCase())).toMatchObject({ subject: 'Your Raffle Win code', purpose: 'auth_code' })
    const done = await verify(res.body.challengeId, code)
    expect(done.status).toBe(200)
    const [row] = await db.select().from(users).where(eq(users.email, address.toLowerCase()))
    expect(row).toMatchObject({ signupChannel: 'email', phone: null })
    expect(row!.emailVerifiedAt).toBeInstanceOf(Date)
  })

  it('binds the referrer from ref once and tells them; an unknown code is ignored and recorded', async () => {
    const referrer = await member(http)
    const phone = nigerianPhone()
    const res = await start({ identifier: phone, ref: referrer.referralCode.toLowerCase() })
    const done = await verify(res.body.challengeId, await codeSentTo(sms, phone))
    expect(done.status).toBe(200)
    const [row] = await db.select().from(users).where(eq(users.phone, phone))
    expect(row!.referredByUserId).toBe(referrer.userId)
    expect(row!.referredAt).toBeInstanceOf(Date)
    const told = await db.select().from(notifications).where(and(eq(notifications.userId, referrer.userId), eq(notifications.kind, 'referral')))
    expect(told.length).toBeGreaterThan(0)

    const other = nigerianPhone()
    const unknown = await start({ identifier: other, ref: 'ZZZZZZZZ' })
    expect(unknown.status).toBe(200)
    expect((await verify(unknown.body.challengeId, await codeSentTo(sms, other))).status).toBe(200)
    const [stranger] = await db.select().from(users).where(eq(users.phone, other))
    expect(stranger!.referredByUserId).toBeNull()
    const events = await db.select().from(securityEvents).where(eq(securityEvents.kind, 'referral_unknown_code'))
    expect(events.some((e) => (e.details as { code?: string }).code === 'ZZZZZZZZ')).toBe(true)
  })

  it('records the message with the code masked', async () => {
    const phone = nigerianPhone()
    const res = await start({ identifier: phone })
    const code = await codeSentTo(sms, phone)
    const [record] = await db.select().from(outboundMessages).where(and(eq(outboundMessages.refId, res.body.challengeId), eq(outboundMessages.destination, phone)))
    expect(record).toMatchObject({ channel: 'sms', purpose: 'auth_code', status: 'sent', refType: 'auth_challenge' })
    expect(record!.body).toContain('••••••')
    expect(record!.body).not.toContain(code)
  })
})

describe('field rules', () => {
  it('refuses a common password, the identifier as password, a one-word name and a bad identifier', async () => {
    const phone = nigerianPhone()
    const common = await start({ identifier: phone, password: 'password123' })
    expect(common.status).toBe(400)
    expect(common.body.error.fields.password).toBeTruthy()
    const same = await start({ identifier: phone, password: phone })
    expect(same.status).toBe(400)
    expect(same.body.error.fields.password).toBeTruthy()
    const name = await start({ identifier: phone, fullName: 'Ada' })
    expect(name.body.error.fields.fullName).toBeTruthy()
    const bad = await start({ identifier: '12345' })
    expect(bad.status).toBe(400)
    expect(bad.body.error.fields.identifier).toBeTruthy()
  })

  it('refuses an address on the Paystack placeholder domain (spec 8.1.15)', async () => {
    const res = await start({ identifier: `u${'a'.repeat(32)}@pay.play.example.com` })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatchObject({ code: 'INVALID_INPUT', fields: { identifier: AUTH_MESSAGES.reservedEmail } })
  })
})

describe('no account enumeration (spec 1.4, 8.1.6)', () => {
  it('an identifier that already has a password gets the same answer, a notice instead of a code, and nothing verifies', async () => {
    const known = await webMember(app, { email: true })
    const fresh = nigerianPhone()
    const a = await start({ identifier: known.phone! })
    const b = await start({ identifier: fresh })
    expect(a.status).toBe(b.status)
    expect(Object.keys(a.body).sort()).toEqual(Object.keys(b.body).sort())
    expect(a.body.channel).toBe(b.body.channel)
    expect(a.body.sentTo).toMatch(/^\+234 \d{3} \*\*\* \d{4}$/)

    await deliveriesSettled()
    expect(sms.last(known.phone!)?.text).toBe(AUTH_MESSAGES.alreadyHaveAccount)
    expect(sms.codeFor(known.phone!)).toBeNull()
    const [row] = await db.select().from(authChallenges).where(eq(authChallenges.id, a.body.challengeId))
    expect(row).toMatchObject({ purpose: 'signup', codeHash: null, destinationKnown: true })
    for (const guess of ['000000', '123456']) {
      const res = await verify(a.body.challengeId, guess)
      expect(res.body.error).toMatchObject({ code: 'CODE_INVALID', message: 'That code is not right or has expired.' })
    }

    // The same for an email on an account
    const byEmail = await start({ identifier: known.email! })
    expect(byEmail.status).toBe(200)
    await deliveriesSettled()
    expect(email.last(known.email!)?.text).toBe(AUTH_MESSAGES.alreadyHaveAccount)
  })
})

describe('codes (spec 1.3, 8.1.7)', () => {
  it('a wrong code then the right one works; five wrong tries end the challenge', async () => {
    const phone = nigerianPhone()
    const res = await start({ identifier: phone })
    const code = await codeSentTo(sms, phone)
    expect((await verify(res.body.challengeId, wrongCode(code))).body.error.code).toBe('CODE_INVALID')
    expect((await verify(res.body.challengeId, code)).status).toBe(200)

    const other = nigerianPhone()
    const second = await start({ identifier: other })
    const right = await codeSentTo(sms, other)
    for (let i = 0; i < 5; i += 1) expect((await verify(second.body.challengeId, wrongCode(right))).status).toBe(400)
    const late = await verify(second.body.challengeId, right)
    expect(late.status).toBe(400)
    expect(late.body.error.code).toBe('CODE_INVALID')
    const [row] = await db.select().from(authChallenges).where(eq(authChallenges.id, second.body.challengeId))
    expect(row).toMatchObject({ attempts: 5, payload: null, usedAt: null })
    expect(await db.select().from(users).where(eq(users.phone, other))).toHaveLength(0)
  })

  it('counts tries atomically under parallel guesses', async () => {
    const phone = nigerianPhone()
    const res = await start({ identifier: phone })
    const code = await codeSentTo(sms, phone)
    const guesses = await Promise.all(Array.from({ length: 12 }, () => verify(res.body.challengeId, wrongCode(code))))
    expect(guesses.every((g) => g.status === 400 && g.body.error.code === 'CODE_INVALID')).toBe(true)
    const [row] = await db.select().from(authChallenges).where(eq(authChallenges.id, res.body.challengeId))
    expect(row!.attempts).toBe(5)
    expect((await verify(res.body.challengeId, code)).status).toBe(400)
  })

  it('the right code used twice at once makes one account', async () => {
    const phone = nigerianPhone()
    const res = await start({ identifier: phone })
    const code = await codeSentTo(sms, phone)
    const both = await Promise.all([verify(res.body.challengeId, code), verify(res.body.challengeId, code)])
    expect(both.map((r) => r.status).sort()).toEqual([200, 400])
    expect(await db.select().from(users).where(eq(users.phone, phone))).toHaveLength(1)
  })

  it('a code stops working after 10 minutes and its payload is forgotten', async () => {
    const phone = nigerianPhone()
    const res = await start({ identifier: phone })
    const code = await codeSentTo(sms, phone)
    clock.advance(10 * 60 + 1)
    expect((await verify(res.body.challengeId, code)).body.error.code).toBe('CODE_INVALID')
    const [row] = await db.select().from(authChallenges).where(eq(authChallenges.id, res.body.challengeId))
    expect(row!.payload).toBeNull()
  })

  it('resend waits 60 s, replaces the code, keeps the tries used and stops at 3 messages', async () => {
    const phone = nigerianPhone()
    const res = await start({ identifier: phone })
    const first = await codeSentTo(sms, phone)
    const resend = () => http.post('/v1/auth/code/resend').send({ challengeId: res.body.challengeId })

    const early = await resend()
    expect(early.status).toBe(429)
    expect(early.body.error.message).toMatch(/^Wait \d+ seconds? before asking for another code\.$/)

    expect((await verify(res.body.challengeId, wrongCode(first))).status).toBe(400)
    clock.advance(61)
    const again = await resend()
    expect(again.status, JSON.stringify(again.body)).toBe(200)
    expect(again.body.challengeId).toBe(res.body.challengeId)
    const second = await codeSentTo(sms, phone)
    if (second !== first) expect((await verify(res.body.challengeId, first)).status).toBe(400)
    const [row] = await db.select().from(authChallenges).where(eq(authChallenges.id, res.body.challengeId))
    expect(row!.sendCount).toBe(2)
    expect(row!.attempts).toBeGreaterThanOrEqual(1)

    clock.advance(61)
    expect((await resend()).status).toBe(200)
    clock.advance(61)
    const fourth = await resend()
    expect(fourth.status).toBe(429)
    const latest = await codeSentTo(sms, phone)
    expect((await verify(res.body.challengeId, latest)).status).toBe(200)
  })

  it('resend of an unknown or used challenge is CODE_INVALID', async () => {
    const res = await http.post('/v1/auth/code/resend').send({ challengeId: '6a3f8a5e-0000-4000-8000-000000000000' })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('CODE_INVALID')
  })
})

describe('code limits (spec 1.3, 8.1.8)', () => {
  it('3 an hour per destination, then 429 with when to try again', async () => {
    const phone = nigerianPhone()
    for (let i = 0; i < 3; i += 1) expect((await start({ identifier: phone })).status).toBe(200)
    const fourth = await start({ identifier: phone })
    expect(fourth.status).toBe(429)
    expect(fourth.body.error).toMatchObject({ code: 'RATE_LIMITED' })
    expect(fourth.body.error.message).toMatch(/Try again in \d+ minutes?\./)
    clock.advance(3601)
    expect((await start({ identifier: phone })).status).toBe(200)
  })

  it('8 a day per destination', async () => {
    const address = uniqueEmail()
    for (let i = 0; i < 8; i += 1) {
      expect((await start({ identifier: address })).status).toBe(200)
      if (i % 3 === 2) clock.advance(3601)
    }
    clock.advance(3601)
    const ninth = await start({ identifier: address })
    expect(ninth.status).toBe(429)
    expect(ninth.body.error.message).toMatch(/today/)
  })

  it('per IP hash per hour (setting auth.ip_hourly_cap)', async () => {
    await putSetting(db, 'auth.ip_hourly_cap', 2, null)
    try {
      const ip = '10.9.8.7'
      expect((await start({ identifier: nigerianPhone() }).set('X-Forwarded-For', ip)).status).toBe(200)
      expect((await start({ identifier: uniqueEmail() }).set('X-Forwarded-For', ip)).status).toBe(200)
      const third = await start({ identifier: nigerianPhone() }).set('X-Forwarded-For', ip)
      expect(third.status).toBe(429)
      expect(third.body.error.message).toMatch(/this connection/)
      expect((await start({ identifier: nigerianPhone() }).set('X-Forwarded-For', '10.9.8.6')).status).toBe(200)
    } finally {
      await putSetting(db, 'auth.ip_hourly_cap', 10_000, null)
    }
  })

  it('the SMS day cap for new numbers holds their texts back (no 429, AUTH-5) and raises the admin alert once a day', async () => {
    await putSetting(db, 'auth.sms_daily_cap', 0, null)
    try {
      const first = nigerianPhone()
      const a = await start({ identifier: first })
      const b = await start({ identifier: nigerianPhone() })
      // The usual answer, so a 429 cannot tell a new number from a member's; nothing is sent
      expect(a.status).toBe(200)
      expect(b.status).toBe(200)
      await deliveriesSettled()
      expect(sms.last(first)).toBeNull()
      const alerts = await db.select().from(adminAlerts).where(eq(adminAlerts.kind, 'sms_daily_cap'))
      expect(alerts.filter((x) => x.dedupeKey?.startsWith('sms_daily_cap:unknown:'))).toHaveLength(1)
      // Email codes are not capped by it
      expect((await start({ identifier: uniqueEmail() })).status).toBe(200)
      // Numbers already on an account draw on the other cap
      const known = await webMember(app)
      expect((await start({ identifier: known.phone! })).status).toBe(200)
    } finally {
      await putSetting(db, 'auth.sms_daily_cap', 500, null)
    }
  })
})

describe('devCode and NOT_READY (spec 1.3)', () => {
  it('outside production with no provider: devCode comes back and verifies; nothing is sent', async () => {
    const phone = nigerianPhone()
    const res = await start({ identifier: phone }, bare.http)
    expect(res.status).toBe(200)
    expect(res.body.devCode).toMatch(/^\d{6}$/)
    await deliveriesSettled()
    expect(bare.sms.last(phone)).toBeNull()
    const [record] = await bare.db.select().from(outboundMessages).where(eq(outboundMessages.refId, res.body.challengeId))
    expect(record).toMatchObject({ status: 'skipped', errorKind: 'not_configured' })
    expect((await verify(res.body.challengeId, res.body.devCode, bare.http)).status).toBe(200)
  })

  it('a decoy also carries a devCode, which never verifies', async () => {
    const known = await webMember(bare)
    const res = await start({ identifier: known.phone! }, bare.http)
    expect(res.body.devCode).toMatch(/^\d{6}$/)
    expect((await verify(res.body.challengeId, res.body.devCode, bare.http)).body.error.code).toBe('CODE_INVALID')
  })

  it('production never returns devCode, and answers NOT_READY while the channel is not configured', async () => {
    const phone = nigerianPhone()
    const live = await start({ identifier: phone }, prod.http)
    expect(live.status).toBe(200)
    expect(live.body).not.toHaveProperty('devCode')
    expect(setCookieLine(live)).toBeNull()

    const noSms = await start({ identifier: nigerianPhone() }, prodBare.http)
    expect(noSms.status).toBe(409)
    expect(noSms.body.error).toMatchObject({ code: 'NOT_READY', message: AUTH_MESSAGES.phoneUnavailable })
    const noEmail = await start({ identifier: uniqueEmail() }, prodBare.http)
    expect(noEmail.body.error).toMatchObject({ code: 'NOT_READY', message: AUTH_MESSAGES.emailUnavailable })
  })
})
