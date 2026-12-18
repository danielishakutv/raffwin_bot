/**
 * Foundation of the web platform (package F1): what migration 0028 enforces in
 * the database, the webMember fixture, and the generic helpers in lib/
 * (channels, cookies, identifiers, masking, signed tokens, logging, config).
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { Writable } from 'node:stream'
import { eq, sql } from 'drizzle-orm'
import { pino } from 'pino'
import { describe, expect, it } from 'vitest'
import type { Bootstrap } from '@raffwin/shared'
import { loadConfig, startupWarnings } from '../src/config'
import {
  adminUsers,
  bookAccounts,
  bookEntries,
  notifications,
  outboundMessages,
  paymentEvents,
  users,
} from '../src/db/schema'
import { ProviderError, fakeEmail, fakeSms, fakeTelegram, isRetryable, toProviderError, withChannels } from '../src/lib/channels'
import { clearRefreshCookie, parseCookies, readRefreshCookie, refreshCookie } from '../src/lib/cookies'
import { newOneTimeCode, oneTimeCodeHash, sameHex } from '../src/lib/crypto'
import { HttpError } from '../src/lib/http-error'
import { requireIdentifier } from '../src/lib/identifier'
import { loggerOptions } from '../src/lib/logger'
import { maskForRecord } from '../src/lib/mask'
import { hashPlayerPassword, verifyPlayerPassword } from '../src/lib/password-hash'
import { signToken, verifyToken } from '../src/lib/signed-token'
import { verifyTelegramData } from '../src/lib/telegram-auth'
import { enqueue } from '../src/services/notify'
import { member, webMember } from './fixtures'
import { initData, telegramId, testApp, uniqueUsername } from './helpers'

const app = testApp()
const { ctx, db, http } = app

/** The Postgres error under drizzle's wrapper */
async function pgError(p: Promise<unknown>): Promise<{ code?: string; constraint?: string; message: string }> {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error, 'expected the database to refuse').not.toBeNull()
  const e = error as { cause?: { code?: string; constraint?: string; message: string }; code?: string; constraint?: string; message: string }
  return e.cause ?? e
}

const referral = () => randomBytes(4).toString('hex').toUpperCase()

describe('migration 0028 in the database', () => {
  it('lets an account exist without Telegram, and keeps only verified, lower-case emails in email', async () => {
    const [ok] = await db
      .insert(users)
      .values({ telegramId: null, username: uniqueUsername('m'), referralCode: referral(), email: `ok.${randomUUID()}@example.com`, emailVerifiedAt: new Date(), signupChannel: 'email' })
      .returning()
    expect(ok!.telegramId).toBeNull()
    expect((await pgError(db.insert(users).values({ telegramId: null, referralCode: referral(), email: `unverified.${randomUUID()}@example.com` }))).constraint).toBe(
      'users_email_verified',
    )
    expect(
      (await pgError(db.insert(users).values({ telegramId: null, referralCode: referral(), email: `Upper.${randomUUID()}@example.com`, emailVerifiedAt: new Date() }))).constraint,
    ).toBe('users_email_verified')
    // One verified email, one account, whatever its case
    expect((await pgError(db.insert(users).values({ telegramId: null, referralCode: referral(), email: ok!.email, emailVerifiedAt: new Date() }))).constraint).toBe('users_email_key')
  })

  it('accepts only argon2id password hashes, always with their time', async () => {
    const base = { telegramId: null, referralCode: referral() }
    expect((await pgError(db.insert(users).values({ ...base, passwordHash: 'plaintext', passwordSetAt: new Date() }))).constraint).toBe('users_password')
    expect((await pgError(db.insert(users).values({ ...base, passwordHash: await hashPlayerPassword('a-long-passphrase') }))).constraint).toBe('users_password')
  })

  it('a notification is unique per player, channel and dedupe key', async () => {
    const m = await member(http)
    const key = `same:${randomUUID()}`
    expect(await enqueue(db, { userId: m.userId, kind: 'system', text: 'x', dedupeKey: key })).toBe('queued')
    expect(await enqueue(db, { userId: m.userId, kind: 'system', text: 'x', dedupeKey: key })).toBe('duplicate')
    // The same key on another channel is another message: enqueue writes the inbox copy under it too (spec 3.3)
    const rows = await db.select().from(notifications).where(eq(notifications.dedupeKey, key))
    expect(rows.map((r) => r.channel).sort()).toEqual(['inapp', 'telegram'])
    // A Telegram row must name the chat
    expect((await pgError(db.insert(notifications).values({ userId: m.userId, telegramId: null, channel: 'telegram', kind: 'system', text: 'x' }))).constraint).toBe(
      'notifications_addressed',
    )
  })

  it('outbound messages are never deleted, payment events never change, book entries can only be voided', async () => {
    const [om] = await db.insert(outboundMessages).values({ channel: 'sms', purpose: 'test', destination: '+2348030000000', body: 'hello' }).returning()
    expect((await pgError(db.delete(outboundMessages).where(eq(outboundMessages.id, om!.id)))).message).toMatch(/refused|not allowed|delete/i)

    const [ev] = await db
      .insert(paymentEvents)
      .values({ event: 'charge.success', reference: `RAFF-${randomBytes(16).toString('hex').toUpperCase()}`, payloadHash: randomBytes(32).toString('hex'), payload: { a: 1 } })
      .returning()
    await pgError(db.update(paymentEvents).set({ event: 'changed' }).where(eq(paymentEvents.id, ev!.id)))
    await pgError(db.delete(paymentEvents).where(eq(paymentEvents.id, ev!.id)))

    const [admin] = await db.insert(adminUsers).values({ name: 'Books admin', username: `bk_${randomBytes(4).toString('hex')}`, role: 'finance' }).returning()
    const [acct] = await db.insert(bookAccounts).values({ name: `Bank ${randomUUID()}`, kind: 'bank', createdByAdminId: admin!.id }).returning()
    const [entry] = await db
      .insert(bookEntries)
      .values({ accountId: acct!.id, direction: 'in', amountKobo: 500_000, category: 'sales_settlement', occurredOn: '2026-12-17', note: 'Settlement', idempotencyKey: randomUUID(), createdByAdminId: admin!.id })
      .returning()
    await pgError(db.update(bookEntries).set({ amountKobo: 1 }).where(eq(bookEntries.id, entry!.id)))
    await pgError(db.delete(bookEntries).where(eq(bookEntries.id, entry!.id)))
    await db.update(bookEntries).set({ voidedAt: new Date(), voidedByAdminId: admin!.id, voidReason: 'Entered twice' }).where(eq(bookEntries.id, entry!.id))
    // Once voided, it stays as it is
    await pgError(db.update(bookEntries).set({ voidReason: 'Changed my mind' }).where(eq(bookEntries.id, entry!.id)))
    expect((await pgError(db.insert(bookEntries).values({ accountId: acct!.id, direction: 'in', amountKobo: 0, category: 'other_in', occurredOn: '2026-12-17', note: 'x', idempotencyKey: randomUUID(), createdByAdminId: admin!.id }))).constraint).toBe('book_entries_amount')
  })

  it('every legacy account was moved by the email step: no unverified address is left in email', async () => {
    const [row] = await db.execute<{ n: number }>(sql`select count(*)::int as n from users where email is not null and email_verified_at is null`).then((r) => r.rows)
    expect(row!.n).toBe(0)
  })
})

describe('fixtures', () => {
  it('member() still signs in through Telegram as before', async () => {
    const m = await member(http)
    expect(typeof m.telegramId).toBe('number')
    const boot = await m.get('/v1/bootstrap')
    expect(boot.status).toBe(200)
    expect((boot.body as Bootstrap).profile).toMatchObject({ telegramId: m.telegramId, hasPassword: false, signupChannel: 'telegram', emailVerified: false })
  })

  it('webMember() is a web account: no Telegram id, a verified phone, a password, a real session', async () => {
    const w = await webMember(app)
    expect(w.telegramId).toBeNull()
    const boot = await w.get('/v1/bootstrap')
    expect(boot.status, JSON.stringify(boot.body)).toBe(200)
    const profile = (boot.body as Bootstrap).profile!
    expect(profile).toMatchObject({ id: w.userId, telegramId: null, phone: w.phone, phoneVerified: true, hasPassword: true, signupChannel: 'phone', isAdmin: false })
    const [row] = await db.select().from(users).where(eq(users.id, w.userId))
    expect(await verifyPlayerPassword(row!.passwordHash, w.password)).toBe(true)
  })

  it('webMember() can have an email, or only an email', async () => {
    const both = await webMember(app, { email: true })
    expect((await both.get('/v1/bootstrap')).body.profile).toMatchObject({ email: both.email, emailVerified: true, phoneVerified: true })
    const emailOnly = await webMember(app, { phone: null, email: true })
    expect((await emailOnly.get('/v1/bootstrap')).body.profile).toMatchObject({ phone: null, email: emailOnly.email, signupChannel: 'email' })
  })

  it('the bot admin sign-in from the app is retired for every account', async () => {
    // The bot no longer runs the chat sign-in, so the route that started it is gone (spec 3.6, 4.1)
    const w = await webMember(app)
    const res = await w.post('/v1/admin-signin')
    expect(res.status).toBe(404)
  })
})

describe('channels', () => {
  it('ctx.sendTelegram and ctx.channels.telegram are one slot', async () => {
    const t = fakeTelegram()
    const c = withChannels({ ...ctx, channels: undefined } as never)
    expect(c.channels.telegram).toBeUndefined()
    c.sendTelegram = t.send
    expect(c.channels.telegram).toBe(t.send)
    c.channels.telegram = undefined
    expect(c.sendTelegram).toBeUndefined()
  })

  it('testApp installs recording SMS and email fakes', async () => {
    expect(ctx.channels.sms).toBe(app.sms)
    expect(ctx.channels.email).toBe(app.email)
    await ctx.channels.sms!.send('+2348031112222', 'Your Raffle Win code is 123456', { purpose: 'auth_code' })
    expect(app.sms.codeFor('+2348031112222')).toBe('123456')
    expect(app.sms.last()).toMatchObject({ units: 1, purpose: 'auth_code' })
    await ctx.channels.email!.send({ to: 'Ada@Example.com', subject: 'Code', text: 'Use 654321 to sign in', html: '<p>654321</p>', purpose: 'auth_code' })
    expect(app.email.codeFor('ada@example.com')).toBe('654321')
  })

  it('fakes fail on demand with a classified ProviderError', async () => {
    const sms = fakeSms()
    sms.failNext('rate_limited')
    await expect(sms.send('+2348030000001', 'x')).rejects.toMatchObject({ kind: 'rate_limited', provider: 'termii' })
    await expect(sms.send('+2348030000001', 'x')).resolves.toMatchObject({ units: 1 })
    sms.failFor('+2348030000002', 'bad_destination')
    await expect(sms.send('+2348030000002', 'x')).rejects.toBeInstanceOf(ProviderError)
    sms.clear()
    expect(sms.sent).toHaveLength(0)
    const email = fakeEmail()
    email.failFor('X@example.com', 'rejected')
    await expect(email.send({ to: 'x@example.com', subject: 's', text: 't', html: 'h', purpose: 'test' })).rejects.toMatchObject({ kind: 'rejected' })
    expect(isRetryable('unreachable')).toBe(true)
    expect(isRetryable('bad_destination')).toBe(false)
    const wrapped = toProviderError(new TypeError('fetch failed https://secret.example/?api_key=abc'), 'termii')
    expect(wrapped).toMatchObject({ kind: 'unreachable', provider: 'termii' })
    expect(wrapped.message).not.toContain('api_key')
  })
})

describe('lib helpers', () => {
  it('builds the refresh cookie: HttpOnly, SameSite=Strict, Path=/, Secure outside development and test', () => {
    const now = Date.now()
    const inTest = refreshCookie(ctx.config, 'tok-en_1', now + 60_000, now)
    expect(inTest).toBe('rw_rt=tok-en_1; Max-Age=60; Path=/; HttpOnly; SameSite=Strict')
    const prod = refreshCookie({ NODE_ENV: 'production' }, 'tok', now + 1000, now)
    expect(prod).toMatch(/; HttpOnly; SameSite=Strict; Secure$/)
    expect(clearRefreshCookie({ NODE_ENV: 'staging' })).toBe('rw_rt=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict; Secure')
    expect(readRefreshCookie('a=1; rw_rt=abc%2Ddef; rw_rt=second')).toBe('abc-def')
    expect(readRefreshCookie('a=1')).toBeNull()
    expect(parseCookies('bad=%E0%A4%A; ok=1').get('ok')).toBe('1')
    expect(parseCookies('bad=%E0%A4%A').has('bad')).toBe(false)
  })

  it('normalises an identifier or names the field', () => {
    expect(requireIdentifier('0803 123 4567')).toEqual({ kind: 'phone', value: '+2348031234567' })
    expect(requireIdentifier(' A@B.CO ')).toEqual({ kind: 'email', value: 'a@b.co' })
    const e = (() => {
      try {
        requireIdentifier('nope', 'newContact')
        return null
      } catch (error) {
        return error as HttpError
      }
    })()
    expect(e).toBeInstanceOf(HttpError)
    expect(e!.code).toBe('INVALID_INPUT')
    expect(e!.fields).toHaveProperty('newContact')
  })

  it('masks codes and link tokens before a message is recorded', () => {
    expect(maskForRecord('Your code is 012345. Ref 1234567')).toBe('Your code is ••••••. Ref 1234567')
    expect(maskForRecord('Open https://app.example.com/claim#t=AbC_123-xyz now')).toBe('Open https://app.example.com/claim#t=•••• now')
  })

  it('makes 6-digit codes and compares their hashes in constant time', () => {
    for (let i = 0; i < 50; i++) expect(newOneTimeCode()).toMatch(/^\d{6}$/)
    const id = randomUUID()
    expect(sameHex(oneTimeCodeHash(id, '000123'), oneTimeCodeHash(id, '000123'))).toBe(true)
    expect(sameHex(oneTimeCodeHash(id, '000123'), oneTimeCodeHash(randomUUID(), '000123'))).toBe(false)
    expect(sameHex('', '')).toBe(false)
  })

  it('signs tokens per purpose', () => {
    const t = signToken('s'.repeat(48), 'unsubscribe', 'user-1')
    expect(verifyToken('s'.repeat(48), 'unsubscribe', t)).toBe('user-1')
    expect(verifyToken('s'.repeat(48), 'claim', t)).toBeNull()
    expect(verifyToken('x'.repeat(48), 'unsubscribe', t)).toBeNull()
    expect(verifyToken('s'.repeat(48), 'unsubscribe', `${t}x`)).toBeNull()
    expect(verifyToken('s'.repeat(48), 'unsubscribe', 'garbage')).toBeNull()
  })

  it('player passwords are argon2id; no account still costs a hash', async () => {
    const h = await hashPlayerPassword('correct horse battery')
    expect(h.startsWith('$argon2id$')).toBe(true)
    expect(await verifyPlayerPassword(h, 'correct horse battery')).toBe(true)
    expect(await verifyPlayerPassword(h, 'wrong')).toBe(false)
    expect(await verifyPlayerPassword(null, 'anything')).toBe(false)
  })

  it('never logs the refresh cookie, a password or a code', () => {
    let out = ''
    const sink = new Writable({
      write(chunk: Buffer, _enc, done) {
        out += chunk.toString()
        done()
      },
    })
    const opts = loggerOptions({ LOG_LEVEL: 'info', NODE_ENV: 'test' })
    const log = pino(opts, sink)
    log.info(
      {
        req: { headers: { cookie: 'rw_rt=SECRET-REFRESH', authorization: 'Bearer SECRET-ACCESS', 'x-paystack-signature': 'SECRET-SIG' }, body: { password: 'SECRET-PW', code: '987654', recoveryCode: 'SECRET-RC' } },
        res: { headers: { 'set-cookie': 'rw_rt=SECRET-SET; HttpOnly' } },
      },
      'request',
    )
    expect(out).toContain('request')
    expect(out).not.toMatch(/SECRET|987654/)
    // Wildcards: the same names in any object one level down
    log.warn({ body: { master: 'SECRET-MASTER', newPassword: 'SECRET-NEW' }, call: { api_key: 'SECRET-TERMII', secretKey: 'SECRET-PAYSTACK', apiKey: 'SECRET-KEY', token: 'SECRET-TOKEN' } }, 'wildcards')
    expect(out).toContain('wildcards')
    expect(out).not.toMatch(/SECRET|987654/)
  })
})

describe('config', () => {
  const base = { NODE_ENV: 'test', DATABASE_URL: 'postgres://u:p@localhost/db', BOT_USERNAME: 'raffwin_test_bot', JWT_SECRET: 'x'.repeat(48), IP_HASH_SALT: 'test-salt-test-salt' }

  it('runs without a bot token; Telegram sign-in defaults to legacy', () => {
    const c = loadConfig({ ...base, BOT_TOKEN: '' })
    expect(c.BOT_TOKEN).toBeUndefined()
    expect(c.TELEGRAM_LOGIN).toBe('legacy')
    expect(c.PAYSTACK_API_URL).toBe('https://api.paystack.co')
    expect(verifyTelegramData(initData({ id: telegramId() }), c.BOT_TOKEN, { maxAgeSeconds: 3600, now: Date.now() })).toEqual({ ok: false, reason: 'no_bot' })
    expect(ctx.config.TELEGRAM_LOGIN).toBe('full')
  })

  it('an env file with no NODE_ENV runs as production, never relaxed', () => {
    const { NODE_ENV: _drop, ...noEnv } = base
    const c = loadConfig({ ...noEnv, CORS_ORIGINS: 'https://app.example.com' })
    expect(c.NODE_ENV).toBe('production')
    // And the localhost default for CORS is refused there, naming the fallback
    expect(() => loadConfig(noEnv)).toThrow(/CORS_ORIGINS must list https origins only, not http:\/\/localhost:5173 \(NODE_ENV is production/)
  })

  it('staging and production refuse TELEGRAM_LOGIN=full and plain-http CORS origins; development and test allow them', () => {
    const live = { ...base, CORS_ORIGINS: 'https://raffwin.example' }
    for (const NODE_ENV of ['staging', 'production']) {
      expect(() => loadConfig({ ...live, NODE_ENV, TELEGRAM_LOGIN: 'full' })).toThrow(/TELEGRAM_LOGIN=full is for tests only/)
      expect(() => loadConfig({ ...live, NODE_ENV, CORS_ORIGINS: 'https://raffwin.example,http://raffwin.example' })).toThrow(/CORS_ORIGINS/)
      expect(loadConfig({ ...live, NODE_ENV, TELEGRAM_LOGIN: 'legacy' }).TELEGRAM_LOGIN).toBe('legacy')
    }
    for (const NODE_ENV of ['development', 'test']) {
      expect(loadConfig({ ...base, NODE_ENV, TELEGRAM_LOGIN: 'full' }).CORS_ORIGINS).toEqual(['http://localhost:5173'])
    }
  })

  it('names at start every missing setting that switches a feature off', () => {
    const bare = loadConfig({ ...base, BOT_TOKEN: '' })
    const warned = startupWarnings(bare).join('\n')
    for (const key of ['PUBLIC_APP_URL', 'ADMIN_APP_URL', 'ADMIN_DATA_KEY', 'BOT_TOKEN']) expect(warned).toContain(key)
    const full = loadConfig({
      ...base,
      BOT_TOKEN: `123456:${'A'.repeat(35)}`,
      PUBLIC_APP_URL: 'https://raffwin.example/',
      ADMIN_APP_URL: 'https://admin.raffwin.example/',
      ADMIN_DATA_KEY: Buffer.alloc(32).toString('base64url'),
    })
    expect(startupWarnings(full)).toEqual([])
  })

  it('refuses a plain-http Paystack address outside development and test', () => {
    expect(() => loadConfig({ ...base, PAYSTACK_API_URL: 'http://127.0.0.1:9999' })).not.toThrow()
    expect(() =>
      loadConfig({ ...base, NODE_ENV: 'staging', ADMIN_DATA_KEY: Buffer.alloc(32).toString('base64url'), PAYSTACK_API_URL: 'http://127.0.0.1:9999' }),
    ).toThrow(/PAYSTACK_API_URL/)
  })
})
