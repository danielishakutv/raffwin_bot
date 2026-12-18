/**
 * Adding or changing a phone or email (spec 1.4, 8.1.9) and the phone
 * requirement (spec 8.1.14): the password first, a code to the new contact,
 * "already on another account" said only after the code, a notice to the old
 * contact, and money, KYC and entries needing a verified phone while SMS works.
 */
import { randomUUID } from 'node:crypto'
import { and, eq, gte } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { securityEvents, users } from '../src/db/schema'
import { createSession } from '../src/services/auth'
import { setOverride } from '../src/services/features'
import { createRaffle, credit, webMember, type WebMember } from './fixtures'
import { nigerianPhone } from './helpers'
import { codeSentTo, deliveriesSettled, enableCodeProviders, legacyAccount, uniqueEmail, webAuthApp, wrongCode } from './web-auth-helpers'

const PUBLIC_APP_URL = 'https://play.example.com'
const app = await webAuthApp('acct_contact', { PUBLIC_APP_URL })
const { http, db, ctx, sms, email } = app
await enableCodeProviders(ctx)
// Email works, SMS was never set up: the phone requirement steps aside (spec 8.1.14)
const noSms = await webAuthApp('acct_contact_nosms', { PUBLIC_APP_URL })
await enableCodeProviders(noSms.ctx, { email: true })

const start = (m: WebMember, identifier: string, password = m.password) => m.post('/v1/account/contact/start', { identifier, password })
const verify = (m: WebMember, challengeId: string, code: string) => m.post('/v1/account/contact/verify', { challengeId, code })

async function userRow(id: string) {
  const [row] = await db.select().from(users).where(eq(users.id, id))
  return row!
}

describe('POST /v1/account/contact/*', () => {
  it('adds an email to a phone account', async () => {
    const m = await webMember(app)
    const address = uniqueEmail('add')
    const s = await start(m, address.toUpperCase())
    expect(s.status, JSON.stringify(s.body)).toBe(200)
    expect(s.body.channel).toBe('email')
    const done = await verify(m, s.body.challengeId, await codeSentTo(email, address))
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(done.body).toMatchObject({ id: m.userId, email: address, emailVerified: true, phone: m.phone, phoneVerified: true })
    expect((await http.post('/v1/auth/login').send({ identifier: address, password: m.password })).status).toBe(200)
  })

  it('changes the phone and tells the old number', async () => {
    const m = await webMember(app)
    const phone = nigerianPhone()
    const s = await start(m, phone)
    const done = await verify(m, s.body.challengeId, await codeSentTo(sms, phone))
    expect(done.status).toBe(200)
    expect(done.body.phone).toBe(phone)
    await deliveriesSettled()
    const notice = sms.last(m.phone!)
    expect(notice).toMatchObject({ purpose: 'contact_notice' })
    expect(notice!.text).toMatch(/was changed to/)
    expect(notice!.text).not.toContain(phone)
    expect((await http.post('/v1/auth/login').send({ identifier: m.phone, password: m.password })).status).toBe(401)
    expect((await http.post('/v1/auth/login').send({ identifier: phone, password: m.password })).status).toBe(200)
  })

  it('needs the right password, and a wrong one counts toward the sign-in lock', async () => {
    const m = await webMember(app)
    const since = new Date(ctx.now() - 1000)
    const res = await start(m, uniqueEmail(), 'not-my-password')
    expect(res.status).toBe(400)
    expect(res.body.error.fields.password).toBeTruthy()
    const failures = await db
      .select()
      .from(securityEvents)
      .where(and(eq(securityEvents.kind, 'login_failed'), eq(securityEvents.userId, m.userId), gte(securityEvents.occurredAt, since)))
    expect(failures.length).toBeGreaterThan(0)

    for (let i = 0; i < 4; i += 1) await start(m, uniqueEmail(), `wrong-${i}-password`)
    const locked = await start(m, uniqueEmail())
    expect(locked.status).toBe(429)
    expect(locked.body.error.code).toBe('RATE_LIMITED')
    // Live sessions are untouched by a lock
    expect((await m.get('/v1/profile')).status).toBe(200)
  })

  it('says a contact is on another account only after the code, and changes nothing', async () => {
    const other = await webMember(app, { email: true })
    const m = await webMember(app)
    const s = await start(m, other.email!)
    expect(s.status).toBe(200)
    const done = await verify(m, s.body.challengeId, await codeSentTo(email, other.email!))
    expect(done.status).toBe(409)
    expect(done.body.error).toMatchObject({ code: 'CONTACT_IN_USE', message: 'That number or email is already on another Raffle Win account.' })
    expect((await userRow(m.userId)).email).toBeNull()

    const p = await start(m, other.phone!)
    const phoneDone = await verify(m, p.body.challengeId, await codeSentTo(sms, other.phone!))
    expect(phoneDone.body.error.code).toBe('CONTACT_IN_USE')
    expect((await userRow(m.userId)).phone).toBe(m.phone)
  })

  it('refuses what is already on the account and an address on the payment domain', async () => {
    const m = await webMember(app, { email: true })
    expect((await start(m, m.phone!)).body.error.fields.identifier).toBe('That is already on your account.')
    expect((await start(m, m.email!)).status).toBe(400)
    const reserved = await start(m, 'me@pay.play.example.com')
    expect(reserved.status).toBe(400)
    expect(reserved.body.error.code).toBe('INVALID_INPUT')
  })

  it('a code works only for the account that asked for it, and only once', async () => {
    const a = await webMember(app)
    const b = await webMember(app)
    const address = uniqueEmail('mine')
    const s = await start(a, address)
    const code = await codeSentTo(email, address)
    expect((await verify(b, s.body.challengeId, code)).body.error.code).toBe('CODE_INVALID')
    expect((await verify(a, s.body.challengeId, wrongCode(code))).body.error.code).toBe('CODE_INVALID')
    expect((await verify(a, s.body.challengeId, code)).status).toBe(200)
    expect((await verify(a, s.body.challengeId, code)).body.error.code).toBe('CODE_INVALID')
    expect((await userRow(b.userId)).email).toBeNull()
  })

  it('allows 5 contact codes a day per account', async () => {
    const m = await webMember(app)
    for (let i = 0; i < 5; i += 1) expect((await start(m, uniqueEmail('day'))).status).toBe(200)
    const sixth = await start(m, uniqueEmail('day'))
    expect(sixth.status).toBe(429)
    expect(sixth.body.error.code).toBe('RATE_LIMITED')
  })

  it('sends an account with no password yet to set one first', async () => {
    const legacy = await legacyAccount(ctx, { phone: nigerianPhone() })
    const s = await createSession(ctx, legacy.id, randomUUID(), { ipHash: null, userAgent: 'vitest', requestId: randomUUID(), route: 'test' })
    const res = await http.post('/v1/account/contact/start').set('authorization', `Bearer ${s.accessToken}`).send({ identifier: uniqueEmail(), password: 'anything-at-all' })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('NOT_READY')
  })

  it('never changes a contact through PATCH /v1/profile', async () => {
    const m = await webMember(app)
    expect((await m.patch('/v1/profile', { email: uniqueEmail() })).status).toBe(400)
    expect((await m.patch('/v1/profile', { phone: nigerianPhone() })).status).toBe(400)
  })
})

describe('the phone requirement (spec 8.1.14)', () => {
  const kycBody = { fullName: 'Ada Obi', state: 'Lagos', city: 'Ikeja', motorPark: 'Ojota Motor Park' }

  it('while SMS works: an email-only account cannot save KYC, enter or send Raffs', async () => {
    const m = await webMember(app, { phone: null, email: true })
    const friend = await webMember(app)
    await setOverride(db, 'raffs_transfer', m.userId, true, 'test', null)
    await credit(db, m.userId, 1000)
    const raffle = await createRaffle(db)
    const answers = [
      await m.put('/v1/kyc', kycBody),
      await m.post('/v1/entries', { raffleId: raffle.id, qty: 1, idempotencyKey: randomUUID() }),
      await m.post('/v1/transfers', { to: friend.username, raffs: 10, idempotencyKey: randomUUID() }),
    ]
    for (const res of answers) expect(res.body.error).toMatchObject({ code: 'PHONE_REQUIRED', message: 'Add and verify your phone number first.' })

    // Adding the phone opens them
    const phone = nigerianPhone()
    const s = await start(m, phone)
    expect((await verify(m, s.body.challengeId, await codeSentTo(sms, phone))).status).toBe(200)
    expect((await m.put('/v1/kyc', kycBody)).status).toBe(200)
    expect((await m.post('/v1/entries', { raffleId: raffle.id, qty: 1, idempotencyKey: randomUUID() })).status).toBe(201)
    expect((await m.post('/v1/transfers', { to: friend.username, raffs: 10, idempotencyKey: randomUUID() })).status).toBe(201)
  })

  it('while no SMS provider is set up: a verified email is enough', async () => {
    const m = await webMember(noSms, { phone: null, email: true })
    await credit(noSms.db, m.userId, 1000)
    const raffle = await createRaffle(noSms.db)
    expect((await m.put('/v1/kyc', kycBody)).status).toBe(200)
    expect((await m.post('/v1/entries', { raffleId: raffle.id, qty: 1, idempotencyKey: randomUUID() })).status).toBe(201)
  })
})
