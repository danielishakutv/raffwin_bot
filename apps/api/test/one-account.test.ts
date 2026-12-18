/**
 * One account per person: no phone or email on two accounts (the owner's
 * rule, 18 Dec). Every path that can put a phone or an email on a player, or
 * make a player, answers a contact that is already taken with a clear refusal:
 * never a 500, never a second account, never a contact moved off its owner.
 *
 *   sign-up             a taken contact never makes an account (decoy or
 *                       claim, spec 1.4 and 8.1.6), whatever form the number
 *                       is typed in; two sign-ups racing for one contact end
 *                       with one account and one CONTACT_IN_USE; another
 *                       spelling of a taken mailbox (a trailing dot, a
 *                       quoted local part) is refused as not an address
 *   contact change      two players racing for one email: one gets it
 *   password/first      a taken contact and a free one get the same answer
 *                       (a code to the contact given, spec 8.1.6); the
 *                       taken one is CONTACT_IN_USE only at verify, after
 *                       the code proved control (spec 8.1.9)
 *   KYC                never writes back a phone read before a change
 *   Telegram phone      one stored form, so 0803... cannot sit beside +234803...
 */
import { randomUUID } from 'node:crypto'
import { count, eq, inArray, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { AUTH_MESSAGES, EMAIL_PLAIN_ONLY, maskPhone } from '@raffwin/shared'
import { authChallenges, users } from '../src/db/schema'
import { saveKyc } from '../src/services/account'
import { saveVerifiedPhone } from '../src/services/phone'
import { putSetting } from '../src/services/settings'
import { webMember } from './fixtures'
import { contactProof, initData, nigerianPhone, testApp, uniqueUsername } from './helpers'
import { codeSentTo, deliveriesSettled, enableCodeProviders, legacyAccount, newPassword, uniqueEmail, webAuthApp } from './web-auth-helpers'

const PUBLIC_APP_URL = 'https://play.example.com'
const app = await webAuthApp('one_account', { PUBLIC_APP_URL })
const { http, db, ctx, sms, email } = app
await enableCodeProviders(ctx)
/** The same schema the way production runs it: /auth/telegram signs in only accounts with no password */
const legacyMode = testApp({ PUBLIC_APP_URL, TELEGRAM_LOGIN: 'legacy' }, { schema: app.schema })

const meta = () => ({ ipHash: 'iphash-one-account', userAgent: 'vitest', requestId: randomUUID(), route: 'test' })
const signupStart = (identifier: string, fullName = 'Ada Obi') => http.post('/v1/auth/signup/start').send({ identifier, password: newPassword(), fullName })
const signupVerify = (challengeId: string, code: string) => http.post('/v1/auth/signup/verify').send({ challengeId, code })

async function userRow(id: string) {
  const [row] = await db.select().from(users).where(eq(users.id, id))
  return row!
}

async function playerCount(): Promise<number> {
  const [row] = await db.select({ n: count() }).from(users)
  return Number(row?.n ?? 0)
}

async function holdersOfPhone(phone: string): Promise<string[]> {
  return (await db.select({ id: users.id }).from(users).where(eq(users.phone, phone))).map((r) => r.id)
}

async function holdersOfEmail(address: string): Promise<string[]> {
  return (await db.select({ id: users.id }).from(users).where(sql`lower(${users.email}) = ${address.toLowerCase()}`)).map((r) => r.id)
}

/** "+2348031234567" -> "803 123-4567": a national number with a space and a dash */
function spaced(e164: string): string {
  const n = e164.slice(4)
  return `${n.slice(0, 3)} ${n.slice(3, 6)}-${n.slice(6)}`
}

/** A legacy account signed in through /auth/telegram, as the Mini App does, and its bearer header */
async function telegramSession(phone: string | null = null) {
  const legacy = await legacyAccount(ctx, { phone })
  const open = await legacyMode.http.post('/v1/auth/telegram').send({ initData: initData({ id: legacy.telegramId!, username: uniqueUsername('tg') }) })
  expect(open.status, JSON.stringify(open.body)).toBe(200)
  return { legacy, bearer: `Bearer ${open.body.accessToken as string}` }
}

describe('sign-up never makes a second account for a contact that is taken', () => {
  it('a number on an account, typed in any form, gets the decoy and nothing is created', async () => {
    const owner = await webMember(app)
    const before = await playerCount()
    for (const typed of [`0${owner.phone!.slice(4)}`, owner.phone!.slice(4), spaced(owner.phone!)]) {
      const res = await signupStart(typed)
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      expect(res.body.sentTo).toBe(maskPhone(owner.phone!))
      const [row] = await db.select().from(authChallenges).where(eq(authChallenges.id, res.body.challengeId))
      expect(row).toMatchObject({ purpose: 'signup', destination: owner.phone, codeHash: null })
      const guess = await signupVerify(res.body.challengeId, '123456')
      expect(guess.body.error.code).toBe('CODE_INVALID')
    }
    await deliveriesSettled()
    expect(sms.codeFor(owner.phone!)).toBeNull()
    expect(await playerCount()).toBe(before)
    expect(await holdersOfPhone(owner.phone!)).toEqual([owner.userId])
  })

  it('a number on a Telegram-era account, typed as 234..., claims that same row', async () => {
    const phone = nigerianPhone()
    const legacy = await legacyAccount(ctx, { phone })
    const before = await playerCount()
    const res = await signupStart(`234${phone.slice(4)}`)
    expect(res.status).toBe(200)
    const done = await signupVerify(res.body.challengeId, await codeSentTo(sms, phone))
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(done.body.claimed).toBe(true)
    expect(await playerCount()).toBe(before)
    expect(await holdersOfPhone(phone)).toEqual([legacy.id])
  })

  it('two sign-ups with the same number at once: one account, the other a clear CONTACT_IN_USE', async () => {
    const phone = nigerianPhone()
    const a = await signupStart(phone, 'Ada Obi')
    const codeA = await codeSentTo(sms, phone)
    const b = await signupStart(`0${phone.slice(4)}`, 'Bola Ade')
    const codeB = await codeSentTo(sms, phone)
    expect(a.body.challengeId).not.toBe(b.body.challengeId)

    const results = await Promise.all([signupVerify(a.body.challengeId, codeA), signupVerify(b.body.challengeId, codeB)])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    const refused = results.find((r) => r.status === 409)!
    expect(refused.body.error).toMatchObject({ code: 'CONTACT_IN_USE', message: AUTH_MESSAGES.contactInUse })
    expect(await holdersOfPhone(phone)).toHaveLength(1)
  })

  it('two sign-ups with the same email in different case at once: one account', async () => {
    const address = uniqueEmail('race')
    const a = await signupStart(address.toUpperCase())
    const codeA = await codeSentTo(email, address)
    const b = await signupStart(`  ${address}  `)
    const codeB = await codeSentTo(email, address)

    const results = await Promise.all([signupVerify(a.body.challengeId, codeA), signupVerify(b.body.challengeId, codeB)])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    expect(results.find((r) => r.status === 409)!.body.error.code).toBe('CONTACT_IN_USE')
    expect(await holdersOfEmail(address)).toHaveLength(1)
  })

  it('another spelling of a taken mailbox (a trailing dot, a quoted local part) is 400 INVALID_INPUT and makes nothing', async () => {
    const owner = await webMember(app, { email: true })
    const address = owner.email!
    const at = address.indexOf('@')
    const forms = [`${address}.`, `"${address.slice(0, at)}"${address.slice(at)}`, `${address.toUpperCase()}.`]
    const before = await playerCount()
    for (const typed of forms) {
      const res = await signupStart(typed)
      expect(res.status, JSON.stringify(res.body)).toBe(400)
      expect(res.body.error).toMatchObject({ code: 'INVALID_INPUT', fields: { identifier: 'That email does not look right' } })
      expect(res.body.challengeId).toBeUndefined()
    }
    await deliveriesSettled()
    const spellings = forms.map((f) => f.toLowerCase())
    const [made] = await db.select({ n: count() }).from(authChallenges).where(inArray(authChallenges.destination, spellings))
    expect(Number(made?.n)).toBe(0)
    for (const f of spellings) expect(email.last(f)).toBeNull()
    expect(email.last(address)).toBeNull()
    expect(await playerCount()).toBe(before)
    expect(await holdersOfEmail(address)).toEqual([owner.userId])

    // A Unicode domain is refused with what to do, not converted to its punycode twin
    const unicode = await signupStart(`${address.slice(0, at)}@bücher.de`)
    expect(unicode.status).toBe(400)
    expect(unicode.body.error).toMatchObject({ code: 'INVALID_INPUT', fields: { identifier: EMAIL_PLAIN_ONLY } })
  })
})

describe('contact change: two players racing for one email', () => {
  it('exactly one ends with it; the other gets CONTACT_IN_USE and keeps what it had', async () => {
    const a = await webMember(app)
    const b = await webMember(app, { email: true })
    const address = uniqueEmail('both')
    const sa = await a.post('/v1/account/contact/start', { identifier: address, password: a.password })
    expect(sa.status, JSON.stringify(sa.body)).toBe(200)
    const codeA = await codeSentTo(email, address)
    const sb = await b.post('/v1/account/contact/start', { identifier: address.toUpperCase(), password: b.password })
    expect(sb.status, JSON.stringify(sb.body)).toBe(200)
    const codeB = await codeSentTo(email, address)

    const results = await Promise.all([
      a.post('/v1/account/contact/verify', { challengeId: sa.body.challengeId, code: codeA }),
      b.post('/v1/account/contact/verify', { challengeId: sb.body.challengeId, code: codeB }),
    ])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    expect(results.find((r) => r.status === 409)!.body.error).toMatchObject({ code: 'CONTACT_IN_USE', message: AUTH_MESSAGES.contactInUse })
    const holders = await holdersOfEmail(address)
    expect(holders).toHaveLength(1)
    // The loser's own email is untouched
    if (holders[0] === a.userId) expect((await userRow(b.userId)).email).toBe(b.email)
    else expect((await userRow(a.userId)).email).toBeNull()
  })
})

describe('/account/password/first never says whether a contact is registered before the code (spec 8.1.6, 8.1.9)', () => {
  const firstPassword = (bearer: string, identifier: string) => http.post('/v1/account/password/first').set('authorization', bearer).send({ password: newPassword(), identifier })

  /** What a start answer shows, with the per-request values replaced by their type */
  function shape(res: { status: number; body: Record<string, unknown> }) {
    return { status: res.status, keys: Object.keys(res.body).sort(), channel: res.body.channel }
  }

  /** The columns of an account that a refused claim must leave alone */
  async function contactState(id: string) {
    const row = await userRow(id)
    return { phone: row.phone, phoneVerifiedAt: row.phoneVerifiedAt, email: row.email, emailVerifiedAt: row.emailVerifiedAt, passwordHash: row.passwordHash, status: row.status }
  }

  it('a taken contact and a free one get the same answer at start: a code to the contact given', async () => {
    const other = await webMember(app, { email: true })
    const { bearer } = await telegramSession()
    const pairs: Array<[string, string]> = [
      [other.phone!, nigerianPhone()],
      [`0${other.phone!.slice(4)}`, `0${nigerianPhone().slice(4)}`],
      [other.email!.toUpperCase(), uniqueEmail('free').toUpperCase()],
    ]
    for (const [taken, free] of pairs) {
      const a = await firstPassword(bearer, taken)
      const b = await firstPassword(bearer, free)
      expect(a.status, JSON.stringify(a.body)).toBe(200)
      expect(shape(a)).toEqual(shape(b))
      expect(a.body).toMatchObject({ challengeId: expect.any(String) })
    }
    // Each code went to the contact as given: the taken one to its owner, who alone can use it
    await deliveriesSettled()
    expect(sms.codeFor(other.phone!)).toMatch(/^\d{6}$/)
    expect(email.codeFor(other.email!)).toMatch(/^\d{6}$/)
  })

  it('the code for a taken contact proves control, then the answer is CONTACT_IN_USE and neither account changes', async () => {
    const other = await webMember(app, { email: true })
    const legacyPhone = await legacyAccount(ctx, { phone: nigerianPhone() })
    for (const [identifier, fake, to] of [
      [spaced(other.phone!), sms, other.phone!],
      [other.email!.toUpperCase(), email, other.email!],
      [spaced(legacyPhone.phone!), sms, legacyPhone.phone!],
    ] as const) {
      const { legacy, bearer } = await telegramSession()
      const owner = to === legacyPhone.phone ? legacyPhone.id : other.userId
      const ownerBefore = await contactState(owner)
      const start = await firstPassword(bearer, identifier)
      expect(start.status, JSON.stringify(start.body)).toBe(200)
      const done = await signupVerify(start.body.challengeId, await codeSentTo(fake, to))
      expect(done.status, JSON.stringify(done.body)).toBe(409)
      expect(done.body.error).toMatchObject({ code: 'CONTACT_IN_USE', message: AUTH_MESSAGES.contactInUse })
      expect(await contactState(legacy.id)).toMatchObject({ phone: null, email: null, passwordHash: null })
      expect(await contactState(owner)).toEqual(ownerBefore)
    }
    expect(await holdersOfPhone(other.phone!)).toEqual([other.userId])
    expect(await holdersOfEmail(other.email!)).toEqual([other.userId])
    expect(await holdersOfPhone(legacyPhone.phone!)).toEqual([legacyPhone.id])
  })

  it('after the SMS day caps a taken number and a free one still get the same answer', async () => {
    const other = await webMember(app)
    const { bearer } = await telegramSession()
    const free = nigerianPhone()
    // Known cap spent: the same 429 for both
    await putSetting(db, 'auth.sms_daily_cap_known', 0, null)
    try {
      const a = await firstPassword(bearer, other.phone!)
      const b = await firstPassword(bearer, free)
      expect([a.status, b.status], JSON.stringify([a.body, b.body])).toEqual([429, 429])
      expect({ ...a.body.error, requestId: null }).toEqual({ ...b.body.error, requestId: null })
    } finally {
      await putSetting(db, 'auth.sms_daily_cap_known', 500, null)
    }
    // Unknown cap spent: the usual answer for both (the free number's text is held back)
    await putSetting(db, 'auth.sms_daily_cap', 0, null)
    try {
      const a = await firstPassword(bearer, other.phone!)
      const b = await firstPassword(bearer, free)
      expect([a.status, b.status], JSON.stringify([a.body, b.body])).toEqual([200, 200])
      expect(shape(a)).toEqual(shape(b))
      await deliveriesSettled()
      expect(sms.last(free)).toBeNull()
    } finally {
      await putSetting(db, 'auth.sms_daily_cap', 500, null)
    }
  })

  it('asking again and again is held to the code limits (3 an hour per number), taken or not', async () => {
    const other = await webMember(app)
    const free = nigerianPhone()
    const { bearer } = await telegramSession()
    for (const identifier of [other.phone!, free]) {
      for (let i = 0; i < 3; i += 1) expect((await firstPassword(bearer, identifier)).status).toBe(200)
      const fourth = await firstPassword(bearer, identifier)
      expect(fourth.status).toBe(429)
      expect(fourth.body.error.code).toBe('RATE_LIMITED')
    }
  })

  it('a contact on no account still gets its code and ends on this account', async () => {
    const { legacy, bearer } = await telegramSession()
    const address = uniqueEmail('free')
    const password = newPassword()
    const start = await http.post('/v1/account/password/first').set('authorization', bearer).send({ password, identifier: address })
    expect(start.status, JSON.stringify(start.body)).toBe(200)
    const done = await signupVerify(start.body.challengeId, await codeSentTo(email, address))
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(await holdersOfEmail(address)).toEqual([legacy.id])
  })
})

describe('KYC writes no phone it did not verify', () => {
  it('saving KYC without a contact share keeps a phone changed since the request read the account', async () => {
    const m = await webMember(app)
    const stale = await userRow(m.userId)
    const changed = nigerianPhone()
    // A contact change committed while this KYC request was on its way
    await db.update(users).set({ phone: changed, phoneVerifiedAt: new Date(ctx.now()) }).where(eq(users.id, m.userId))
    await saveKyc(ctx, stale, { fullName: 'Ada Obi', state: 'Lagos', city: 'Ikeja', motorPark: 'Ojota Motor Park' }, meta())
    const row = await userRow(m.userId)
    expect(row.phone).toBe(changed)
    expect(row.kycCompletedAt).toBeInstanceOf(Date)
    expect(await holdersOfPhone(m.phone!)).toEqual([])
  })
})

describe('a Telegram-verified phone is stored in one form only', () => {
  it('saveVerifiedPhone normalises: 0803... cannot sit beside +234803... on another account', async () => {
    const owner = await legacyAccount(ctx, { phone: nigerianPhone() })
    const other = await legacyAccount(ctx, { phone: null })
    await expect(saveVerifiedPhone(ctx, other, `0${owner.phone!.slice(4)}`, 'bot')).rejects.toMatchObject({ code: 'PHONE_IN_USE' })
    expect((await userRow(other.id)).phone).toBeNull()

    const fresh = nigerianPhone()
    const saved = await saveVerifiedPhone(ctx, other, spaced(fresh), 'bot')
    expect(saved.phone).toBe(fresh)
    await expect(saveVerifiedPhone(ctx, other, '12345', 'bot')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('PUT /v1/phone with a share of a number on another account is PHONE_IN_USE, and nothing moves', async () => {
    const owner = await webMember(app)
    const { legacy, bearer } = await telegramSession()
    const res = await http
      .put('/v1/phone')
      .set('authorization', bearer)
      .send({ contactProof: contactProof(legacy.telegramId!, `0${owner.phone!.slice(4)}`) })
    expect(res.status, JSON.stringify(res.body)).toBe(409)
    expect(res.body.error.code).toBe('PHONE_IN_USE')
    expect((await userRow(legacy.id)).phone).toBeNull()
    expect(await holdersOfPhone(owner.phone!)).toEqual([owner.userId])
  })
})
