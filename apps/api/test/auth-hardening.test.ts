/**
 * Player sign-in fixes from the 18 Dec review (server-auth-admin): staging
 * never answers with devCode (carry-forward 11), the lost-response window of
 * a refresh (12), a Telegram-shared phone on an account with a password
 * (AUTH-1), a reset code to a contact the account has left (AUTH-2), IPv6
 * counted by its /64 (AUTH-3), single-use, short-lived initData (AUTH-4), the
 * SMS day caps that must not reveal who has an account (AUTH-5), and the
 * suspended sentence that pointed web players at the bot (E2E-5).
 */
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { AUTH_MESSAGES } from '@raffwin/shared'
import { loadConfig } from '../src/config'
import { authChallenges, outboundMessages, sessions, users } from '../src/db/schema'
import { hashClientIp, sha256Hex } from '../src/lib/crypto'
import { hashPlayerPassword } from '../src/lib/password-hash'
import { createSession, LOST_RESPONSE_WINDOW_MS } from '../src/services/auth'
import { putSetting } from '../src/services/settings'
import { webMember } from './fixtures'
import { contactProof, initData, nigerianPhone } from './helpers'
import { codeSentTo, deliveriesSettled, enableCodeProviders, legacyAccount, newPassword, refreshCookieOf, uniqueEmail, webAuthApp, withCookie } from './web-auth-helpers'

const app = await webAuthApp('auth_hard', { TELEGRAM_LOGIN: 'legacy' })
const { http, db, ctx, sms, clock } = app
await enableCodeProviders(ctx)
// Staging with no SMS or email provider: must behave as production
const staging = await webAuthApp('auth_hard_stg', { NODE_ENV: 'staging', TELEGRAM_LOGIN: 'legacy' })
const meta = { ipHash: null, userAgent: 'vitest', requestId: randomUUID(), route: 'test' }

const start = (body: Record<string, unknown>, h = http) => h.post('/v1/auth/signup/start').send({ fullName: 'Ada Obi', password: newPassword(), ...body })

/** A Telegram-era account that has set a password, with a live session */
async function claimedLegacy(phone = nigerianPhone()) {
  const legacy = await legacyAccount(ctx, { phone })
  await db.update(users).set({ passwordHash: await hashPlayerPassword(newPassword()), passwordSetAt: new Date(), claimedAt: new Date() }).where(eq(users.id, legacy.id))
  const s = await createSession(ctx, legacy.id, randomUUID(), meta)
  return { legacy, auth: `Bearer ${s.accessToken}` }
}

describe('staging behaves as production (carry-forward 11)', () => {
  it('never answers with devCode: an unconfigured channel is NOT_READY, and public config says sign-up is off', async () => {
    const phone = await start({ identifier: nigerianPhone() }, staging.http)
    expect(phone.status).toBe(409)
    expect(phone.body.error).toMatchObject({ code: 'NOT_READY', message: AUTH_MESSAGES.phoneUnavailable })
    expect(phone.body).not.toHaveProperty('devCode')
    const email = await staging.http.post('/v1/auth/reset/start').send({ identifier: uniqueEmail() })
    expect(email.status).toBe(409)
    const config = await staging.http.get('/v1/public/config')
    expect(config.status).toBe(200)
    expect(config.body.signup).toEqual({ phone: false, email: false })
  })

  it('refuses TELEGRAM_LOGIN=full outside development and test', () => {
    const base = { DATABASE_URL: 'postgres://x@localhost/x', JWT_SECRET: 'x'.repeat(48), IP_HASH_SALT: 'test-salt-test-salt', TELEGRAM_LOGIN: 'full' }
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(/TELEGRAM_LOGIN/)
    expect(() => loadConfig({ ...base, NODE_ENV: 'staging' })).toThrow(/TELEGRAM_LOGIN/)
    expect(loadConfig({ ...base, NODE_ENV: 'test' }).TELEGRAM_LOGIN).toBe('full')
  })
})

describe('the lost-response re-rotation has a time limit (carry-forward 12)', () => {
  it('an old token presented after the window, its successor never used, revokes the family', async () => {
    const m = await webMember(app)
    const login = await http.post('/v1/auth/login').send({ identifier: m.phone, password: m.password })
    expect(login.status).toBe(200)
    const first = refreshCookieOf(login)!
    const rotated = await withCookie(http.post('/v1/auth/refresh'), first)
    expect(rotated.status).toBe(200)
    const second = refreshCookieOf(rotated)!

    // The real device never used `second`; a copy of `first` turns up later
    clock.advance(LOST_RESPONSE_WINDOW_MS / 1000 + 5)
    const replay = await withCookie(http.post('/v1/auth/refresh'), first)
    expect(replay.status).toBe(401)
    const [row] = await db.select().from(sessions).where(eq(sessions.refreshTokenHash, sha256Hex(second)))
    expect(row?.revokedReason).toBe('reuse_detected')
    expect((await withCookie(http.post('/v1/auth/refresh'), second)).status).toBe(401)
  })

  it('inside the window the lost response is still repaired', async () => {
    const m = await webMember(app)
    const login = await http.post('/v1/auth/login').send({ identifier: m.phone, password: m.password })
    const first = refreshCookieOf(login)!
    expect((await withCookie(http.post('/v1/auth/refresh'), first)).status).toBe(200)
    clock.advance(LOST_RESPONSE_WINDOW_MS / 1000 - 30)
    const again = await withCookie(http.post('/v1/auth/refresh'), first)
    expect(again.status).toBe(200)
    expect(refreshCookieOf(again)).toBeTruthy()
  })
})

describe('a Telegram-shared phone never moves the phone of an account with a password (AUTH-1)', () => {
  it('PUT /v1/phone is refused and changes nothing', async () => {
    const { legacy, auth } = await claimedLegacy()
    const attacker = nigerianPhone()
    const res = await http.put('/v1/phone').set('authorization', auth).send({ contactProof: contactProof(Number(legacy.telegramId), attacker) })
    expect(res.status).toBe(403)
    expect(res.body.error.message).toBe(AUTH_MESSAGES.phoneNeedsPassword)
    const [row] = await db.select().from(users).where(eq(users.id, legacy.id))
    expect(row?.phone).toBe(legacy.phone)
  })

  it('contactProof in PUT /v1/kyc is refused too', async () => {
    const { legacy, auth } = await claimedLegacy()
    const res = await http
      .put('/v1/kyc')
      .set('authorization', auth)
      .send({ fullName: 'Ada Obi', state: 'Lagos', city: 'Ikeja', motorPark: 'Ojota Motor Park', contactProof: contactProof(Number(legacy.telegramId), nigerianPhone()) })
    expect(res.status).toBe(403)
    const [row] = await db.select().from(users).where(eq(users.id, legacy.id))
    expect(row?.phone).toBe(legacy.phone)
    expect(row?.kycCompletedAt).toBeNull()
  })

  it('a legacy account with no password may still save its Telegram phone', async () => {
    const legacy = await legacyAccount(ctx)
    const s = await createSession(ctx, legacy.id, randomUUID(), meta)
    const phone = nigerianPhone()
    const res = await http.put('/v1/phone').set('authorization', `Bearer ${s.accessToken}`).send({ contactProof: contactProof(Number(legacy.telegramId), phone) })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const [row] = await db.select().from(users).where(eq(users.id, legacy.id))
    expect(row?.phone).toBe(phone)
  })
})

describe('a reset code sent to a contact the account has left sets nothing (AUTH-2)', () => {
  it('after a contact change the old reset challenge is dead', async () => {
    const m = await webMember(app)
    const oldPhone = m.phone!
    const reset = await http.post('/v1/auth/reset/start').send({ identifier: oldPhone })
    expect(reset.status).toBe(200)
    const oldCode = await codeSentTo(sms, oldPhone)

    const newPhone = nigerianPhone()
    const cs = await m.post('/v1/account/contact/start', { identifier: newPhone, password: m.password })
    expect(cs.status, JSON.stringify(cs.body)).toBe(200)
    const cv = await m.post('/v1/account/contact/verify', { challengeId: cs.body.challengeId, code: await codeSentTo(sms, newPhone) })
    expect(cv.status, JSON.stringify(cv.body)).toBe(200)

    const [voided] = await db.select().from(authChallenges).where(eq(authChallenges.id, reset.body.challengeId))
    expect(voided?.usedAt).not.toBeNull()
    const evil = newPassword()
    const done = await http.post('/v1/auth/reset/verify').send({ challengeId: reset.body.challengeId, code: oldCode, password: evil })
    expect(done.status).toBe(400)
    expect(done.body.error.code).toBe('CODE_INVALID')
    expect((await http.post('/v1/auth/login').send({ identifier: newPhone, password: evil })).status).toBe(401)
    expect((await http.post('/v1/auth/login').send({ identifier: newPhone, password: m.password })).status).toBe(200)
  })

  it('reset/verify refuses a code whose destination is no longer the account contact, even if not voided', async () => {
    const m = await webMember(app)
    const reset = await http.post('/v1/auth/reset/start').send({ identifier: m.phone })
    const code = await codeSentTo(sms, m.phone!)
    // The contact moved by a path that leaves the challenge open
    await db.update(users).set({ phone: nigerianPhone() }).where(eq(users.id, m.userId))
    const done = await http.post('/v1/auth/reset/verify').send({ challengeId: reset.body.challengeId, code, password: newPassword() })
    expect(done.body.error?.code).toBe('CODE_INVALID')
  })
})

describe('per-IP limits count an IPv6 address by its /64 (AUTH-3)', () => {
  it('two addresses in one /64 share one hash; another /64 does not', () => {
    const salt = 'salt-salt-salt-salt'
    expect(hashClientIp('2001:db8:1:2::1', salt)).toBe(hashClientIp('2001:db8:1:2:ffff:1:2:3', salt))
    expect(hashClientIp('2001:db8:1:2::1', salt)).not.toBe(hashClientIp('2001:db8:1:3::1', salt))
    expect(hashClientIp('10.0.0.1', salt)).not.toBe(hashClientIp('10.0.0.2', salt))
  })

  it('the hourly code cap per connection holds across addresses of one /64', async () => {
    await putSetting(db, 'auth.ip_hourly_cap', 2, null)
    try {
      const at = (n: number) => `2001:db8:77:${n}::${Math.floor(Math.random() * 60_000).toString(16)}`
      expect((await start({ identifier: nigerianPhone() }).set('X-Forwarded-For', at(1))).status).toBe(200)
      expect((await start({ identifier: nigerianPhone() }).set('X-Forwarded-For', at(1))).status).toBe(200)
      const third = await start({ identifier: nigerianPhone() }).set('X-Forwarded-For', at(1))
      expect(third.status).toBe(429)
      expect((await start({ identifier: nigerianPhone() }).set('X-Forwarded-For', at(2))).status).toBe(200)
    } finally {
      await putSetting(db, 'auth.ip_hourly_cap', 10_000, null)
    }
  })
})

describe('Telegram initData is single use and short-lived for the player sign-in (AUTH-4)', () => {
  it('the same string never opens a second session', async () => {
    const legacy = await legacyAccount(ctx, { phone: nigerianPhone() })
    const data = initData({ id: Number(legacy.telegramId) })
    expect((await http.post('/v1/auth/telegram').send({ initData: data })).status).toBe(200)
    const replay = await http.post('/v1/auth/telegram').send({ initData: data })
    expect(replay.status).toBe(401)
    expect(replay.body.error.code).toBe('AUTH_INVALID')
  })

  it('a string older than five minutes is refused, whatever INITDATA_MAX_AGE_SECONDS says', async () => {
    expect(ctx.config.INITDATA_MAX_AGE_SECONDS).toBe(3600)
    const legacy = await legacyAccount(ctx)
    const old = initData({ id: Number(legacy.telegramId) }, { authDate: Math.floor(ctx.now() / 1000) - 600 })
    const res = await http.post('/v1/auth/telegram').send({ initData: old })
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('AUTH_EXPIRED')
  })
})

describe('the SMS day caps never tell a member number from a stranger (AUTH-5)', () => {
  it('unknown cap spent: both get the usual answer; only the member is texted; the alert is raised', async () => {
    const member = await webMember(app)
    await putSetting(db, 'auth.sms_daily_cap', 0, null)
    try {
      const stranger = nigerianPhone()
      const a = await start({ identifier: stranger })
      const b = await start({ identifier: member.phone })
      const c = await http.post('/v1/auth/reset/start').send({ identifier: nigerianPhone() })
      const d = await http.post('/v1/auth/reset/start').send({ identifier: member.phone })
      expect([a.status, b.status, c.status, d.status]).toEqual([200, 200, 200, 200])
      expect(Object.keys(a.body).sort()).toEqual(Object.keys(b.body).sort())
      await deliveriesSettled()
      expect(sms.last(stranger)).toBeNull()
      const [held] = await db.select().from(outboundMessages).where(eq(outboundMessages.refId, a.body.challengeId))
      expect(held).toMatchObject({ status: 'skipped', errorKind: 'daily_cap' })
    } finally {
      await putSetting(db, 'auth.sms_daily_cap', 500, null)
    }
  })

  it('known cap spent: both get the same 429', async () => {
    const member = await webMember(app)
    await putSetting(db, 'auth.sms_daily_cap_known', 0, null)
    try {
      const a = await start({ identifier: nigerianPhone() })
      const b = await http.post('/v1/auth/reset/start').send({ identifier: member.phone })
      expect(a.status).toBe(429)
      expect(b.status).toBe(429)
      expect(a.body.error.message).toBe(b.body.error.message)
    } finally {
      await putSetting(db, 'auth.sms_daily_cap_known', 500, null)
    }
  })
})

describe('a suspended web player is not sent to the bot (E2E-5)', () => {
  it('names support, not /paysupport', async () => {
    const m = await webMember(app)
    await db.update(users).set({ status: 'suspended' }).where(eq(users.id, m.userId))
    const res = await m.get('/v1/profile')
    expect(res.status).toBe(403)
    expect(res.body.error.message).toBe(AUTH_MESSAGES.accountSuspended)
    expect(res.body.error.message).not.toMatch(/paysupport|bot/)
  })
})
