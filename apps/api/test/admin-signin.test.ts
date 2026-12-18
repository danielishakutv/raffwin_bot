/**
 * The admin sign-in second step without Telegram (spec 4.1, 8.4.1 to 8.4.4):
 * an authenticator app with replay protection and recovery codes, a code by
 * email, the bot as the fallback, enrolment for a brand-new admin, the
 * server-side "protect this account" prompt, the TOTP routes and the admin's
 * own email. Runs in a schema of its own, because it switches email on in
 * Settings > Integrations, which every other file expects off.
 */
import { randomUUID } from 'node:crypto'
import { and, eq, isNull } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { TOTP_PROMPT_MAX_DISMISSALS } from '@raffwin/shared/admin-web'
import { hashPassword, issueTicket } from '../src/admin/session'
import { issueRecoveryCodes, sealSecret } from '../src/admin/totp'
import { adminRecoveryCodes, adminUsers, authChallenges, outboundMessages } from '../src/db/schema'
import { newTotpSecret, totpCode, totpStep } from '../src/lib/admin-crypto'
import { codeIn, fakeTelegram } from '../src/lib/channels'
import { saveIntegration } from '../src/services/integrations'
import { initData, isolatedSchema, telegramId, testApp } from './helpers'

const MASTER = 'signin-master-password-2026'
const schema = await isolatedSchema('signin')
const { http, db, ctx, email } = testApp({ ADMIN_MASTER_PASSWORD_HASH: await hashPassword(MASTER) }, { schema })
const bot = fakeTelegram()
ctx.sendTelegram = bot.send

let ipSeq = Math.floor(Math.random() * 200) * 1000
/** A client IP per request, so the per-connection limit of one test never trips another */
function clientIp(): string {
  ipSeq += 1
  return `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq & 255}`
}

interface Account {
  id: string
  username: string
  password: string
  email: string | null
  telegramId: number | null
}

async function account(opts: { email?: boolean; telegram?: boolean; signedInBefore?: boolean; role?: string } = {}): Promise<Account> {
  const tg = telegramId()
  const username = `sa_${tg}`
  const password = `pw-${randomUUID()}`
  const address = opts.email === false ? null : `${username}@example.com`
  const [row] = await db
    .insert(adminUsers)
    .values({
      name: 'Signin Admin',
      username,
      email: address,
      telegramId: opts.telegram === false ? null : tg,
      telegramUsername: opts.telegram === false ? null : `sa${tg}`,
      role: opts.role ?? 'viewer',
      passwordHash: await hashPassword(password),
      lastLoginAt: opts.signedInBefore ? new Date() : null,
    })
    .returning({ id: adminUsers.id })
  return { id: row!.id, username, password, email: address, telegramId: opts.telegram === false ? null : tg }
}

/** An admin with a confirmed authenticator and ten recovery codes */
async function enrolled(): Promise<Account & { secret: string; recoveryCodes: string[] }> {
  const a = await account({ signedInBefore: true })
  const secret = newTotpSecret()
  const recoveryCodes = await db.transaction(async (tx) => {
    await tx.update(adminUsers).set({ totpSecretEnc: sealSecret(ctx, secret), totpConfirmedAt: new Date() }).where(eq(adminUsers.id, a.id))
    return issueRecoveryCodes(tx, a.id, new Date())
  })
  return { ...a, secret, recoveryCodes }
}

const start = (a: Pick<Account, 'username' | 'password'>) => http.post('/admin/v1/auth/web/start').set('x-forwarded-for', clientIp()).send({ master: MASTER, username: a.username, password: a.password })
const verify = (body: { challengeId: string; code?: string; recoveryCode?: string }) => http.post('/admin/v1/auth/web/verify').set('x-forwarded-for', clientIp()).send(body)
const nowCode = (secret: string, offset = 0) => totpCode(secret, totpStep(Date.now()) + offset)

async function signedIn(a: Account): Promise<string> {
  const s = await start(a)
  expect(s.status, JSON.stringify(s.body)).toBe(200)
  const code = s.body.method === 'email' ? email.codeFor(a.email as string) : codeIn(bot.last(a.telegramId as number)?.text ?? '')
  const v = await verify({ challengeId: s.body.challengeId, code: code ?? '' })
  expect(v.status, JSON.stringify(v.body)).toBe(200)
  return v.body.token as string
}

/** A Telegram session, as the old Mini App signs in */
async function telegramSession(a: Account): Promise<string> {
  const ticket = await issueTicket(ctx, a.id, a.telegramId as number)
  const res = await http.post('/admin/v1/auth/ticket').send({ ticket, initData: initData({ id: a.telegramId as number }) })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body.token as string
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

describe('second step: email switched off', () => {
  it('an admin with an email still gets the bot code while email is not set up', async () => {
    const a = await account()
    const s = await start(a)
    expect(s.status, JSON.stringify(s.body)).toBe(200)
    expect(s.body.method).toBe('telegram')
    expect(email.last(a.email as string)).toBeNull()
  })
})

describe('second step: email switched on', () => {
  it('switches ZeptoMail on in this schema', async () => {
    const owner = await account({ role: 'super_admin' })
    await saveIntegration(ctx, owner.id, 'zeptomail', { secrets: { token: 'test-zepto-token' }, config: { fromAddress: 'admin@raffwin.example' }, enabled: true }, {
      ipHash: null,
      userAgent: null,
      requestId: 'test',
      route: 'test',
    })
  })

  it('TOTP comes first; the same code cannot be used twice', async () => {
    const a = await enrolled()
    const s = await start(a)
    expect(s.status, JSON.stringify(s.body)).toBe(200)
    expect(s.body).toMatchObject({ method: 'totp' })
    expect(s.body.sentTo).toBeUndefined()
    expect(email.last(a.email as string)).toBeNull()
    const code = nowCode(a.secret)
    const ok = await verify({ challengeId: s.body.challengeId, code })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(ok.body.admin).toMatchObject({ totpEnrolled: true, protect: { show: false } })
    // A replay of the same code on a fresh challenge is refused (totp_last_step)
    const again = await start(a)
    const replay = await verify({ challengeId: again.body.challengeId, code })
    expect(replay.status).not.toBe(200)
  })

  it('a recovery code works once, typed in any case and without the dash', async () => {
    const a = await enrolled()
    const rc = a.recoveryCodes[0] as string
    const s1 = await start(a)
    const first = await verify({ challengeId: s1.body.challengeId, recoveryCode: rc.replace('-', '').toLowerCase() })
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    const s2 = await start(a)
    const second = await verify({ challengeId: s2.body.challengeId, recoveryCode: rc })
    expect(second.status).not.toBe(200)
    const left = await db.select().from(adminRecoveryCodes).where(and(eq(adminRecoveryCodes.adminId, a.id), isNull(adminRecoveryCodes.usedAt)))
    expect(left).toHaveLength(9)
  })

  it('an admin with an email gets the code by email; using it marks the email verified', async () => {
    const a = await account()
    const s = await start(a)
    expect(s.body).toMatchObject({ method: 'email' })
    expect(s.body.sentTo).toMatch(/@example\.com$/)
    expect(s.body.sentTo).not.toBe(a.email)
    const before = bot.sent.length
    const code = email.codeFor(a.email as string)
    expect(code).toMatch(/^\d{6}$/)
    expect(bot.sent.length).toBe(before)
    const v = await verify({ challengeId: s.body.challengeId, code: code as string })
    expect(v.status, JSON.stringify(v.body)).toBe(200)
    expect(v.body.admin).toMatchObject({ email: a.email, emailVerified: true, protect: { show: true } })
    // The record of the send keeps no code
    const [record] = await db.select().from(outboundMessages).where(and(eq(outboundMessages.adminId, a.id), eq(outboundMessages.purpose, 'admin_code')))
    expect(record?.body).not.toContain(code as string)
  })

  it('an email that fails goes by the bot instead when the bot can reach the admin', async () => {
    const a = await account()
    email.failFor(a.email as string, 'unreachable')
    const s = await start(a)
    expect(s.status, JSON.stringify(s.body)).toBe(200)
    expect(s.body.method).toBe('telegram')
    const code = codeIn(bot.last(a.telegramId as number)?.text ?? '')
    expect((await verify({ challengeId: s.body.challengeId, code: code as string })).status).toBe(200)
  })

  it('an email that fails with nothing to fall back on answers that it could not be sent', async () => {
    const a = await account({ telegram: false })
    email.failFor(a.email as string, 'unreachable')
    const s = await start(a)
    expect(s.status).toBe(502)
    expect(s.body.error.code).toBe('NOT_READY')
  })

  it('email set up but no email on the admin: the bot still lets them in', async () => {
    const a = await account({ email: false, signedInBefore: true })
    const s = await start(a)
    expect(s.status, JSON.stringify(s.body)).toBe(200)
    expect(s.body.method).toBe('telegram')
  })
})

describe('enrol', () => {
  it('a brand-new admin with nothing to receive a code sets up an authenticator to finish signing in', async () => {
    const a = await account({ email: false, telegram: false })
    const s = await start(a)
    expect(s.status, JSON.stringify(s.body)).toBe(200)
    expect(s.body.method).toBe('enrol')
    const secret = s.body.enrol.secret as string
    expect(s.body.enrol.otpauthUri).toContain(secret)
    const v = await verify({ challengeId: s.body.challengeId, code: nowCode(secret) })
    expect(v.status, JSON.stringify(v.body)).toBe(200)
    expect(v.body.recoveryCodes).toHaveLength(10)
    expect(v.body.admin).toMatchObject({ totpEnrolled: true })
    // From now on the authenticator is the second step
    const next = await start(a)
    expect(next.body.method).toBe('totp')
  })

  it('is refused to an admin who has signed in before, with the cause named', async () => {
    const a = await account({ email: false, telegram: false, signedInBefore: true })
    const s = await start(a)
    expect(s.status).toBe(409)
    expect(s.body.error.code).toBe('NOT_READY')
    expect(s.body.error.message).toMatch(/admin:reset-2fa/)
  })

  it('is offered again after the second factor was reset from the shell (enrol_allowed)', async () => {
    const a = await account({ email: false, telegram: false, signedInBefore: true })
    await db.update(adminUsers).set({ enrolAllowed: true }).where(eq(adminUsers.id, a.id))
    expect((await start(a)).body.method).toBe('enrol')
  })
})

describe('protect this account', () => {
  it('three dismissals, then only My account and sign out until an authenticator is confirmed', async () => {
    const a = await account({ email: false, signedInBefore: true })
    const token = await telegramSession(a)
    const me = await http.get('/admin/v1/me').set(bearer(token))
    expect(me.body.protect).toEqual({ show: true, dismissals: 0, mustEnrol: false })
    for (let i = 1; i <= TOTP_PROMPT_MAX_DISMISSALS; i += 1) {
      const d = await http.post('/admin/v1/me/totp/dismiss').set(bearer(token))
      expect(d.status, JSON.stringify(d.body)).toBe(200)
      expect(d.body.protect.dismissals).toBe(i)
    }
    const blocked = await http.get('/admin/v1/team').set(bearer(token))
    expect(blocked.status).toBe(403)
    expect(blocked.body.error.code).toBe('TOTP_REQUIRED')
    expect((await http.post('/admin/v1/me/totp/dismiss').set(bearer(token))).body.error.code).toBe('TOTP_REQUIRED')
    expect((await http.get('/admin/v1/me').set(bearer(token))).body.protect.mustEnrol).toBe(true)

    // Set one up: the password first, then a code from the new secret
    expect((await http.post('/admin/v1/me/totp/start').set(bearer(token)).send({ password: 'wrong-password' })).status).toBe(400)
    const started = await http.post('/admin/v1/me/totp/start').set(bearer(token)).send({ password: a.password })
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    const confirmed = await http.post('/admin/v1/me/totp/confirm').set(bearer(token)).send({ code: nowCode(started.body.secret) })
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200)
    expect(confirmed.body.recoveryCodes).toHaveLength(10)
    expect(confirmed.body.me).toMatchObject({ totpEnrolled: true, protect: { show: false, mustEnrol: false } })
    expect((await http.get('/admin/v1/team').set(bearer(token))).status).toBe(200)

    // Turning it off needs the password and a fresh code, and voids the recovery codes
    const off = await http.post('/admin/v1/me/totp/disable').set(bearer(token)).send({ password: a.password, code: nowCode(started.body.secret, 1) })
    expect(off.status, JSON.stringify(off.body)).toBe(200)
    expect(off.body.totpEnrolled).toBe(false)
    const live = await db.select().from(adminRecoveryCodes).where(and(eq(adminRecoveryCodes.adminId, a.id), isNull(adminRecoveryCodes.voidedAt), isNull(adminRecoveryCodes.usedAt)))
    expect(live).toHaveLength(0)
  })
})

describe('own email', () => {
  it('a code to the new address, a notice to the old one, and the address saved as verified', async () => {
    const a = await account({ signedInBefore: true })
    const token = await signedIn(a)
    const next = `new_${a.username}@example.com`
    expect((await http.post('/admin/v1/me/email/start').set(bearer(token)).send({ email: next, password: 'not-it' })).status).toBe(400)
    const s = await http.post('/admin/v1/me/email/start').set(bearer(token)).send({ email: next.toUpperCase(), password: a.password })
    expect(s.status, JSON.stringify(s.body)).toBe(200)
    expect(s.body.devCode).toBeUndefined()
    const code = email.codeFor(next) as string
    expect(code).toMatch(/^\d{6}$/)
    const wrong = code === '000000' ? '111111' : '000000'
    expect((await http.post('/admin/v1/me/email/verify').set(bearer(token)).send({ challengeId: s.body.challengeId, code: wrong })).body.error.code).toBe('CODE_INVALID')
    const v = await http.post('/admin/v1/me/email/verify').set(bearer(token)).send({ challengeId: s.body.challengeId, code })
    expect(v.status, JSON.stringify(v.body)).toBe(200)
    expect(v.body).toMatchObject({ email: next, emailVerified: true })
    expect(email.last(a.email as string)?.subject).toMatch(/email was changed/)
    // Used once
    expect((await http.post('/admin/v1/me/email/verify').set(bearer(token)).send({ challengeId: s.body.challengeId, code })).status).toBe(400)
    const [challenge] = await db.select().from(authChallenges).where(eq(authChallenges.id, s.body.challengeId))
    expect(challenge).toMatchObject({ purpose: 'admin_email', adminId: a.id, userId: null })
    expect(challenge?.usedAt).not.toBeNull()
  })

  it("refuses another admin's address", async () => {
    const a = await account({ signedInBefore: true })
    const other = await account()
    const token = await telegramSession(a)
    const s = await http.post('/admin/v1/me/email/start').set(bearer(token)).send({ email: other.email, password: a.password })
    expect(s.status).toBe(409)
    expect(s.body.error.code).toBe('CONTACT_IN_USE')
  })
})
