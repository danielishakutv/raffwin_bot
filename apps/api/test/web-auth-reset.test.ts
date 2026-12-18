/**
 * Forgotten password (spec 1.4, 1.5 and 8.1.6, 8.1.7, 8.1.10): the same
 * answer for every identifier, a decoy for an unknown one, the password set
 * with every other session ended, and the challenge purposes kept apart.
 */
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { authChallenges, sessions, users } from '../src/db/schema'
import { webMember } from './fixtures'
import { nigerianPhone } from './helpers'
import { codeSentTo, deliveriesSettled, enableCodeProviders, legacyAccount, newPassword, refreshCookieOf, uniqueEmail, webAuthApp, withCookie } from './web-auth-helpers'

const app = await webAuthApp('wa_reset')
const { http, db, ctx, sms, email, clock } = app
await enableCodeProviders(ctx)

const resetStart = (identifier: string) => http.post('/v1/auth/reset/start').send({ identifier })
const resetVerify = (challengeId: string, code: string, password = newPassword()) => http.post('/v1/auth/reset/verify').send({ challengeId, code, password })

describe('POST /v1/auth/reset/*', () => {
  it('sets a new password, ends every other session and opens a new one', async () => {
    const m = await webMember(app)
    const start = await resetStart(m.phone!)
    expect(start.status).toBe(200)
    expect(start.body.channel).toBe('sms')
    const code = await codeSentTo(sms, m.phone!)
    const password = newPassword()
    const done = await resetVerify(start.body.challengeId, code, password)
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(refreshCookieOf(done)).toHaveLength(43)

    // The old device is signed out, the new session works
    expect((await m.get('/v1/profile')).status).toBe(401)
    expect((await withCookie(http.post('/v1/auth/refresh'), m.refreshToken)).status).toBe(401)
    expect((await http.get('/v1/profile').set('authorization', `Bearer ${done.body.accessToken}`)).status).toBe(200)

    expect((await http.post('/v1/auth/login').send({ identifier: m.phone, password })).status).toBe(200)
    expect((await http.post('/v1/auth/login').send({ identifier: m.phone, password: m.password })).status).toBe(401)
    const revoked = await db.select().from(sessions).where(eq(sessions.userId, m.userId))
    expect(revoked.some((s) => s.revokedReason === 'password_reset')).toBe(true)
  })

  it('answers an unknown identifier the same way, sends nothing, and no code verifies', async () => {
    const known = await webMember(app, { phone: null, email: true })
    const nobody = uniqueEmail('nobody')
    const a = await resetStart(known.email!)
    const b = await resetStart(nobody)
    expect(a.status).toBe(b.status)
    expect(Object.keys(a.body).sort()).toEqual(Object.keys(b.body).sort())
    expect(b.body.sentTo).toMatch(/^n\*\*\*\d@example\.com$|^n\*\*\*[a-z0-9]@example\.com$/)
    await deliveriesSettled()
    expect(email.last(nobody)).toBeNull()
    const [decoy] = await db.select().from(authChallenges).where(eq(authChallenges.id, b.body.challengeId))
    expect(decoy).toMatchObject({ purpose: 'reset', codeHash: null, userId: null, destinationKnown: false })
    expect((await resetVerify(b.body.challengeId, '123456')).body.error.code).toBe('CODE_INVALID')

    // Resend behaves the same for the decoy
    clock.advance(61)
    const again = await http.post('/v1/auth/code/resend').send({ challengeId: b.body.challengeId })
    expect(again.status).toBe(200)
    await deliveriesSettled()
    expect(email.last(nobody)).toBeNull()
  })

  it('keeps the purposes apart: a reset code does not finish a sign-up and the other way round', async () => {
    const m = await webMember(app)
    const reset = await resetStart(m.phone!)
    const resetCode = await codeSentTo(sms, m.phone!)
    const asSignup = await http.post('/v1/auth/signup/verify').send({ challengeId: reset.body.challengeId, code: resetCode })
    expect(asSignup.body.error.code).toBe('CODE_INVALID')

    const phone = nigerianPhone()
    const signup = await http.post('/v1/auth/signup/start').send({ identifier: phone, password: newPassword(), fullName: 'Ada Obi' })
    const signupCode = await codeSentTo(sms, phone)
    expect((await resetVerify(signup.body.challengeId, signupCode)).body.error.code).toBe('CODE_INVALID')
  })

  it('refuses the phone it was sent to as the new password', async () => {
    const m = await webMember(app)
    const start = await resetStart(m.phone!)
    const code = await codeSentTo(sms, m.phone!)
    const res = await resetVerify(start.body.challengeId, code, m.phone!)
    expect(res.status).toBe(400)
    expect(res.body.error.fields.password).toBeTruthy()
  })

  it('a Telegram-era account with its phone on record sets its first password this way and ends claimed', async () => {
    const legacy = await legacyAccount(ctx, { phone: nigerianPhone(), balance: 250 })
    const start = await resetStart(legacy.phone!)
    const done = await resetVerify(start.body.challengeId, await codeSentTo(sms, legacy.phone!))
    expect(done.status).toBe(200)
    const [row] = await db.select().from(users).where(eq(users.id, legacy.id))
    expect(row).toMatchObject({ telegramId: legacy.telegramId, balanceCache: 250 })
    expect(row!.passwordHash).toMatch(/^\$argon2id\$/)
    expect(row!.claimedAt).toBeInstanceOf(Date)
  })

  it('refuses a suspended account after the code, and leaves its password alone', async () => {
    const m = await webMember(app)
    await db.update(users).set({ status: 'suspended' }).where(eq(users.id, m.userId))
    const start = await resetStart(m.phone!)
    const res = await resetVerify(start.body.challengeId, await codeSentTo(sms, m.phone!))
    expect(res.status).toBe(403)
    expect((await http.post('/v1/auth/login').send({ identifier: m.phone, password: m.password })).status).toBe(403)
  })
})
