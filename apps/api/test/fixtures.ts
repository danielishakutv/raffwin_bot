/** Test data builders that go straight to the database (the admin API is tested separately). */
import { randomUUID } from 'node:crypto'
import { expect } from 'vitest'
import type { Bootstrap } from '@raffwin/shared'
import type { AppContext } from '../src/context'
import type { Db } from '../src/db/client'
import { rafflePrizes, raffles, users, type RaffleRow } from '../src/db/schema'
import { newReferralCode } from '../src/lib/crypto'
import { hashPlayerPassword } from '../src/lib/password-hash'
import { createSession } from '../src/services/auth'
import { post } from '../src/services/ledger'
import { contactProof, initData, nigerianPhone, telegramId, uniqueUsername } from './helpers'
import type supertest from 'supertest'

type Http = ReturnType<typeof supertest>

export async function createRaffle(
  db: Db,
  overrides: Partial<typeof raffles.$inferInsert> = {},
): Promise<RaffleRow> {
  const [row] = await db
    .insert(raffles)
    .values({
      slug: `test-${randomUUID().slice(0, 8)}`,
      prizeName: 'Tecno Spark 20',
      model: '128GB',
      category: 'Phones',
      kind: 'phone',
      marketPriceNaira: 150_000,
      entryPriceRaffs: 50,
      entriesTarget: 100,
      deadline: new Date(Date.now() + 86_400_000),
      status: 'open',
      openedAt: new Date(),
      rules: ['One draw, three winners'],
      ...overrides,
    })
    .returning()
  if (!row) throw new Error('raffle insert failed')
  await db.insert(rafflePrizes).values([
    { raffleId: row.id, position: 1, prizeItem: 'Tecno Spark 20', prizeType: 'physical', costNaira: 10_000 },
    { raffleId: row.id, position: 2, prizeItem: '5,000 Raffs credit', prizeType: 'raffs_credit', raffsValue: 5000 },
    { raffleId: row.id, position: 3, prizeItem: '1,000 Raffs credit', prizeType: 'raffs_credit', raffsValue: 1000 },
  ])
  return row
}

export async function credit(db: Db, userId: string, raffs: number): Promise<void> {
  await db.transaction((tx) => post(tx, { userId, type: 'adjustment', raffs, note: 'test credit' }))
}

/** A signed-in player and their requests. telegramId is a number for member(), null for webMember(). */
export interface Member<TelegramId extends number | null = number> {
  userId: string
  telegramId: TelegramId
  username: string
  referralCode: string
  get: (path: string) => supertest.Test
  post: (path: string, body?: object) => supertest.Test
  put: (path: string, body: object) => supertest.Test
  patch: (path: string, body: object) => supertest.Test
}

/** Opens the app with fresh initData: that alone creates the account (no sign-up form). */
export async function member(http: Http, opts: { startParam?: string; username?: string } = {}): Promise<Member> {
  const id = telegramId()
  const username = opts.username ?? uniqueUsername()
  const auth = await http
    .post('/v1/auth/telegram')
    .send({ initData: initData({ id, username, first_name: 'Ada' }, { startParam: opts.startParam }) })
  expect(auth.status, JSON.stringify(auth.body)).toBe(200)
  const token = auth.body.accessToken as string
  const boot = await http.get('/v1/bootstrap').set('authorization', `Bearer ${token}`)
  const profile = (boot.body as Bootstrap).profile
  if (!profile) throw new Error('first open returned no profile')
  return {
    userId: profile.id,
    telegramId: id,
    username: profile.username,
    referralCode: profile.referralCode,
    get: (path) => http.get(path).set('authorization', `Bearer ${token}`),
    post: (path, body) => http.post(path).set('authorization', `Bearer ${token}`).send(body),
    put: (path, body) => http.put(path).set('authorization', `Bearer ${token}`).send(body),
    patch: (path, body) => http.patch(path).set('authorization', `Bearer ${token}`).send(body),
  }
}

/** A web account (webMember): Member with its sign-in details */
export interface WebMember extends Member<null> {
  phone: string | null
  email: string | null
  password: string
  accessToken: string
  refreshToken: string
}

let webSeq = 0

/**
 * An account made on the web (spec 1.1): no Telegram id, a password, and a
 * verified phone (default) or email, or both. The row is written directly
 * (the sign-up routes are A1's) and the session made by services/auth.ts
 * createSession, so the access token is a real one.
 *
 *   webMember(app)                         verified phone
 *   webMember(app, { email: true })        verified phone and a verified email
 *   webMember(app, { phone: null, email: true })   email only (signup_channel 'email')
 */
export async function webMember(
  app: { ctx: AppContext; http: Http },
  opts: { phone?: string | null; email?: boolean | string; username?: string; fullName?: string; password?: string } = {},
): Promise<WebMember> {
  const { ctx, http } = app
  webSeq += 1
  const phone = opts.phone === undefined ? nigerianPhone() : opts.phone
  const email =
    typeof opts.email === 'string' ? opts.email.toLowerCase() : opts.email ? `web${webSeq}.${randomUUID().slice(0, 8)}@example.com` : null
  if (!phone && !email) throw new Error('webMember needs a phone or an email')
  const password = opts.password ?? `web-member-${randomUUID()}`
  const now = new Date(ctx.now())
  const [row] = await ctx.db
    .insert(users)
    .values({
      telegramId: null,
      username: opts.username ?? uniqueUsername('w'),
      fullName: opts.fullName ?? 'Ada Obi',
      phone,
      phoneVerifiedAt: phone ? now : null,
      email,
      emailVerifiedAt: email ? now : null,
      passwordHash: await hashPlayerPassword(password),
      passwordSetAt: now,
      signupChannel: phone ? 'phone' : 'email',
      referralCode: newReferralCode(),
      signedUpAt: now,
      lastSeenAt: now,
    })
    .returning()
  if (!row || !row.username) throw new Error('web member insert failed')
  const tokens = await createSession(ctx, row.id, randomUUID(), { ipHash: null, userAgent: 'vitest', requestId: randomUUID(), route: 'fixture' })
  const token = tokens.accessToken
  return {
    userId: row.id,
    telegramId: null,
    username: row.username,
    referralCode: row.referralCode,
    phone,
    email,
    password,
    accessToken: token,
    refreshToken: tokens.refreshToken,
    get: (path) => http.get(path).set('authorization', `Bearer ${token}`),
    post: (path, body) => http.post(path).set('authorization', `Bearer ${token}`).send(body),
    put: (path, body) => http.put(path).set('authorization', `Bearer ${token}`).send(body),
    patch: (path, body) => http.patch(path).set('authorization', `Bearer ${token}`).send(body),
  }
}

/** A valid KYC body with a fresh, Telegram-signed phone share for this member. */
export function kyc(m: Pick<Member, 'telegramId'>, overrides: Record<string, unknown> = {}) {
  return {
    fullName: 'Ada Obi',
    state: 'Lagos',
    city: 'Ikeja',
    motorPark: 'Ojota Motor Park',
    contactProof: contactProof(m.telegramId, nigerianPhone().slice(1)),
    ...overrides,
  }
}
