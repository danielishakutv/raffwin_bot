/**
 * Telegram-era accounts (spec 1.5, 8.1.10 to 8.1.13): the three ways an
 * existing account gets a password without losing a Raff, an entry or a
 * referral, and the TELEGRAM_LOGIN modes that decide who /auth/telegram lets in.
 */
import { randomUUID } from 'node:crypto'
import { count, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { accountClaimTokens, authChallenges, entries, sessions, users } from '../src/db/schema'
import { claimLink, mintClaimToken } from '../src/services/web-auth/claim-tokens'
import { createRaffle, credit, member, webMember } from './fixtures'
import { contactProof, initData, nigerianPhone, testApp, uniqueUsername } from './helpers'
import {
  codeSentTo,
  enableCodeProviders,
  legacyAccount,
  newPassword,
  refreshCookieOf,
  uniqueEmail,
  webAuthApp,
  withCookie,
  wrongCode,
} from './web-auth-helpers'

const PUBLIC_APP_URL = 'https://play.example.com'
const app = await webAuthApp('wa_claim', { PUBLIC_APP_URL })
const { http, db, ctx, sms, email } = app
await enableCodeProviders(ctx)
// The same schema under the other TELEGRAM_LOGIN modes
const legacyMode = testApp({ PUBLIC_APP_URL, TELEGRAM_LOGIN: 'legacy' }, { schema: app.schema })
const offMode = testApp({ PUBLIC_APP_URL, TELEGRAM_LOGIN: 'off' }, { schema: app.schema })

async function userRow(id: string) {
  const [row] = await db.select().from(users).where(eq(users.id, id))
  return row!
}

async function entryCount(userId: string): Promise<number> {
  const [row] = await db.select({ n: count() }).from(entries).where(eq(entries.userId, userId))
  return Number(row?.n ?? 0)
}

const mint = (userId: string) => mintClaimToken(db, { userId, source: 'bot', nowMs: ctx.now() })
const telegramOpen = (h: typeof http, id: number) => h.post('/v1/auth/telegram').send({ initData: initData({ id, username: uniqueUsername('tg') }) })

describe('path 1: signing up with the phone Telegram verified', () => {
  it('attaches the password to the same row: balance, entries, name and referral code stay', async () => {
    const m = await member(http)
    const phone = nigerianPhone()
    expect((await m.put('/v1/phone', { contactProof: contactProof(m.telegramId, phone.slice(1)) })).status).toBe(200)
    await credit(db, m.userId, 500)
    const raffle = await createRaffle(db)
    expect((await m.post('/v1/entries', { raffleId: raffle.id, qty: 2, idempotencyKey: randomUUID() })).status).toBe(201)
    const before = await userRow(m.userId)
    const entriesBefore = await entryCount(m.userId)
    expect(entriesBefore).toBeGreaterThan(0)

    const start = await http.post('/v1/auth/signup/start').send({ identifier: phone, password: newPassword(), fullName: 'Someone Else' })
    expect(start.status).toBe(200)
    const [challenge] = await db.select().from(authChallenges).where(eq(authChallenges.id, start.body.challengeId))
    expect(challenge).toMatchObject({ purpose: 'claim', userId: m.userId })

    const done = await http.post('/v1/auth/signup/verify').send({ challengeId: start.body.challengeId, code: await codeSentTo(sms, phone) })
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(done.body.claimed).toBe(true)
    expect(refreshCookieOf(done)).toHaveLength(43)

    const after = await userRow(m.userId)
    expect(after).toMatchObject({
      id: before.id,
      telegramId: before.telegramId,
      fullName: before.fullName,
      referralCode: before.referralCode,
      balanceCache: before.balanceCache,
      phone: before.phone,
    })
    expect(after.passwordHash).toMatch(/^\$argon2id\$/)
    expect(after.claimedAt).toBeInstanceOf(Date)
    expect(await entryCount(m.userId)).toBe(entriesBefore)
    expect((await db.select({ n: count() }).from(users).where(eq(users.phone, phone)))[0]!.n).toBe(1)

    // The Telegram session is over; the new one is the same account
    expect((await m.get('/v1/profile')).status).toBe(401)
    const profile = await http.get('/v1/profile').set('authorization', `Bearer ${done.body.accessToken}`)
    expect(profile.body.id).toBe(m.userId)
    expect(after.balanceCache).toBe(before.balanceCache)
  })

  it('a stranger with the number but not the phone cannot claim it', async () => {
    const legacy = await legacyAccount(ctx, { phone: nigerianPhone(), balance: 900 })
    const start = await http.post('/v1/auth/signup/start').send({ identifier: legacy.phone, password: newPassword(), fullName: 'Not Ada' })
    const real = await codeSentTo(sms, legacy.phone!)
    for (let i = 0; i < 5; i += 1) {
      const res = await http.post('/v1/auth/signup/verify').send({ challengeId: start.body.challengeId, code: wrongCode(real) })
      expect(res.body.error.code).toBe('CODE_INVALID')
    }
    // Five wrong tries spend the code, even the right one fails now
    expect((await http.post('/v1/auth/signup/verify').send({ challengeId: start.body.challengeId, code: real })).body.error.code).toBe('CODE_INVALID')
    const row = await userRow(legacy.id)
    expect(row.passwordHash).toBeNull()
    expect(row.balanceCache).toBe(900)
  })
})

describe('path 2: the account link from the old bot', () => {
  it('builds the link with the token in the fragment', async () => {
    expect(claimLink(ctx, 'abc')).toBe('https://play.example.com/claim#t=abc')
  })

  it('check names the account without using the link; complete sets the password; the link is then void', async () => {
    const legacy = await legacyAccount(ctx, { phone: nigerianPhone(), balance: 1200, fullName: 'Ada Lovelace' })
    const token = (await mint(legacy.id))!
    expect(token).toMatch(/^[A-Za-z0-9_-]{30,100}$/)

    for (let i = 0; i < 2; i += 1) {
      const check = await http.post('/v1/auth/claim/check').send({ token })
      expect(check.status).toBe(200)
      expect(check.body).toEqual({ name: 'Ada', maskedPhone: expect.stringMatching(/\*/), needsContact: false, balance: 1200 })
      expect(check.body.maskedPhone).not.toBe(legacy.phone)
    }

    const password = newPassword()
    const done = await http.post('/v1/auth/claim/complete').send({ token, password })
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(done.body.accessToken).toMatch(/^ey/)
    expect(refreshCookieOf(done)).toHaveLength(43)
    const row = await userRow(legacy.id)
    expect(row.claimedAt).toBeInstanceOf(Date)
    expect(row.balanceCache).toBe(1200)
    const [tokenRow] = await db.select().from(accountClaimTokens).where(eq(accountClaimTokens.userId, legacy.id))
    expect(tokenRow!.usedAt).toBeInstanceOf(Date)

    expect((await http.post('/v1/auth/login').send({ identifier: legacy.phone, password })).status).toBe(200)
    const again = await http.post('/v1/auth/claim/check').send({ token })
    expect(again.status).toBe(409)
    expect(again.body.error).toMatchObject({ code: 'ALREADY_REGISTERED', message: 'This account is already set up. Sign in.' })
    expect((await http.post('/v1/auth/claim/complete').send({ token, password: newPassword() })).status).toBe(409)
    expect(await mint(legacy.id)).toBeNull()
  })

  it('answers 404 for a link that never existed or has expired', async () => {
    const unknown = await http.post('/v1/auth/claim/check').send({ token: 'x'.repeat(43) })
    expect(unknown.status).toBe(404)
    expect(unknown.body.error.message).toMatch(/expired or was already used/)

    const legacy = await legacyAccount(ctx, { phone: nigerianPhone() })
    const token = (await mint(legacy.id))!
    // Fourteen days have passed (the clock stays put: initData in later tests is signed with the real time)
    await db.update(accountClaimTokens).set({ expiresAt: new Date(ctx.now() - 1000) }).where(eq(accountClaimTokens.userId, legacy.id))
    expect((await http.post('/v1/auth/claim/check').send({ token })).status).toBe(404)
  })

  it('with no phone or email on record, verifies the contact given first and finishes in signup/verify', async () => {
    const legacy = await legacyAccount(ctx, { phone: null, balance: 300 })
    const token = (await mint(legacy.id))!
    expect((await http.post('/v1/auth/claim/check').send({ token })).body.needsContact).toBe(true)

    const password = newPassword()
    const missing = await http.post('/v1/auth/claim/complete').send({ token, password })
    expect(missing.status).toBe(400)
    expect(missing.body.error.fields.identifier).toBeTruthy()

    const address = uniqueEmail('claim')
    const start = await http.post('/v1/auth/claim/complete').send({ token, password, identifier: address })
    expect(start.status).toBe(200)
    expect(start.body).toMatchObject({ challengeId: expect.any(String), channel: 'email' })
    // Nothing is saved until the code comes back
    expect((await userRow(legacy.id)).passwordHash).toBeNull()

    const done = await http.post('/v1/auth/signup/verify').send({ challengeId: start.body.challengeId, code: await codeSentTo(email, address) })
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(done.body.claimed).toBe(true)
    const row = await userRow(legacy.id)
    expect(row).toMatchObject({ email: address, balanceCache: 300 })
    expect(row.emailVerifiedAt).toBeInstanceOf(Date)
    expect((await http.post('/v1/auth/login').send({ identifier: address, password })).status).toBe(200)
    expect((await http.post('/v1/auth/claim/check').send({ token })).status).toBe(409)
  })

  it('says a contact belongs to another account only after the code, and saves nothing', async () => {
    const other = await webMember(app, { phone: null, email: true })
    const legacy = await legacyAccount(ctx, { phone: null, balance: 40 })
    const token = (await mint(legacy.id))!
    const start = await http.post('/v1/auth/claim/complete').send({ token, password: newPassword(), identifier: other.email })
    expect(start.status).toBe(200)
    const done = await http.post('/v1/auth/signup/verify').send({ challengeId: start.body.challengeId, code: await codeSentTo(email, other.email!) })
    expect(done.status).toBe(409)
    expect(done.body.error.code).toBe('CONTACT_IN_USE')
    const row = await userRow(legacy.id)
    expect(row.passwordHash).toBeNull()
    expect(row.email).toBeNull()
  })

  it('refuses an address on the payment domain', async () => {
    const legacy = await legacyAccount(ctx, { phone: null })
    const token = (await mint(legacy.id))!
    const res = await http.post('/v1/auth/claim/complete').send({ token, password: newPassword(), identifier: 'me@pay.play.example.com' })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_INPUT')
  })

  it('refuses a suspended account', async () => {
    const legacy = await legacyAccount(ctx, { phone: nigerianPhone() })
    await db.update(users).set({ status: 'suspended' }).where(eq(users.id, legacy.id))
    const token = (await mint(legacy.id))!
    const res = await http.post('/v1/auth/claim/complete').send({ token, password: newPassword() })
    expect(res.status).toBe(403)
    expect((await userRow(legacy.id)).passwordHash).toBeNull()
  })
})

describe('path 3: opened inside Telegram, POST /v1/auth/telegram and /v1/account/password/first', () => {
  it('legacy mode: an account without a password gets in and is asked for one', async () => {
    const legacy = await legacyAccount(ctx, { phone: nigerianPhone(), balance: 70 })
    const res = await telegramOpen(legacyMode.http, legacy.telegramId!)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body).toMatchObject({ accessToken: expect.stringMatching(/^ey/), needsPassword: true })
    expect(res.body.refreshToken).toBeUndefined()
    expect(refreshCookieOf(res)).toHaveLength(43)
  })

  it('legacy mode: no new accounts, and none for an account that has a password', async () => {
    const before = await db.select({ n: count() }).from(users)
    const unknown = await telegramOpen(legacyMode.http, 6_000_000_000 + Math.floor(Math.random() * 1_000_000))
    expect(unknown.status).toBe(401)
    expect(unknown.body.error.code).toBe('AUTH_INVALID')
    expect((await db.select({ n: count() }).from(users))[0]!.n).toBe(before[0]!.n)

    const legacy = await legacyAccount(ctx, { phone: nigerianPhone() })
    const token = (await mint(legacy.id))!
    expect((await http.post('/v1/auth/claim/complete').send({ token, password: newPassword() })).status).toBe(200)
    const refused = await telegramOpen(legacyMode.http, legacy.telegramId!)
    expect(refused.status).toBe(401)
    expect(refused.body.error.code).toBe('AUTH_INVALID')
  })

  it('off mode refuses everyone; full mode still creates accounts', async () => {
    const legacy = await legacyAccount(ctx, { phone: nigerianPhone() })
    expect((await telegramOpen(offMode.http, legacy.telegramId!)).status).toBe(401)
    const fresh = await telegramOpen(http, 6_100_000_000 + Math.floor(Math.random() * 1_000_000))
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(200)
    expect(fresh.body.needsPassword).toBe(true)
  })

  it('password/first sets the password at once when the phone is on record, then refuses a second time', async () => {
    const legacy = await legacyAccount(ctx, { phone: nigerianPhone(), balance: 15 })
    const open = await telegramOpen(legacyMode.http, legacy.telegramId!)
    const bearer = `Bearer ${open.body.accessToken}`
    const password = newPassword()
    const res = await http.post('/v1/account/password/first').set('authorization', bearer).send({ password })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(refreshCookieOf(res)).toHaveLength(43)

    // The Telegram session ended with it; the new one is the same account
    expect((await http.get('/v1/profile').set('authorization', bearer)).status).toBe(401)
    expect((await withCookie(http.post('/v1/auth/refresh'), refreshCookieOf(open))).status).toBe(401)
    const fresh = `Bearer ${res.body.accessToken}`
    expect((await http.get('/v1/profile').set('authorization', fresh)).body.id).toBe(legacy.id)
    expect((await userRow(legacy.id)).balanceCache).toBe(15)

    const second = await http.post('/v1/account/password/first').set('authorization', fresh).send({ password: newPassword() })
    expect(second.status).toBe(409)
    expect(second.body.error.code).toBe('ALREADY_REGISTERED')
    expect((await http.post('/v1/auth/login').send({ identifier: legacy.phone, password })).status).toBe(200)
    const revoked = await db.select().from(sessions).where(eq(sessions.userId, legacy.id))
    expect(revoked.some((s) => s.revokedReason === 'password_set')).toBe(true)
  })

  it('password/first with no contact on record verifies the one given first', async () => {
    const legacy = await legacyAccount(ctx, { phone: null })
    const open = await telegramOpen(legacyMode.http, legacy.telegramId!)
    const bearer = `Bearer ${open.body.accessToken}`
    const phone = nigerianPhone()
    const password = newPassword()
    const start = await http.post('/v1/account/password/first').set('authorization', bearer).send({ password, identifier: phone })
    expect(start.status).toBe(200)
    expect(start.body.channel).toBe('sms')
    const done = await http.post('/v1/auth/signup/verify').send({ challengeId: start.body.challengeId, code: await codeSentTo(sms, phone) })
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(done.body.claimed).toBe(true)
    expect(await userRow(legacy.id)).toMatchObject({ phone })
    expect((await http.post('/v1/auth/login').send({ identifier: phone, password })).status).toBe(200)
  })
})
