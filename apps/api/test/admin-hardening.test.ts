/**
 * Admin fixes from the 18 Dec review (server-auth-admin): who may reset,
 * disable or enable an admin (carry-forward 8), edit or archive a role (9),
 * codes kept out of subjects and stored subjects masked (10), staging never
 * answering with devCode (11), the per-admin limit on password and code checks
 * behind a session (ADM-2), the one enrol of admin:reset-2fa used up by any
 * sign-in (ADM-3), role checks on the stored role rather than the cache
 * (ADM-5), the authenticator rule on an old Telegram reset link, and the
 * Telegram reach count on the Overview (SRV-1). Runs in schemas of its own:
 * it switches email on and off and sets the master password.
 */
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { SUPER_ADMIN_ROLE } from '@raffwin/shared/admin-web'
import { startPasswordReset } from '../src/admin/password-reset'
import { invalidateRoles, roleEntry } from '../src/admin/permissions'
import { emailAdmin, hashPassword, issueTicket } from '../src/admin/session'
import { resetSecondFactor, sealSecret } from '../src/admin/totp'
import { adminRoles, adminSessions, adminUsers, outboundMessages, users } from '../src/db/schema'
import { newTotpSecret, totpCode, totpStep } from '../src/lib/admin-crypto'
import { invalidateIntegrations, saveIntegration } from '../src/services/integrations'
import { webMember } from './fixtures'
import { initData, isolatedSchema, telegramId, testApp } from './helpers'

const MASTER = 'hardening-master-password-2026'
const schema = await isolatedSchema('adm_hard')
const app = testApp({ ADMIN_MASTER_PASSWORD_HASH: await hashPassword(MASTER), PUBLIC_APP_URL: 'https://raffwin.example' }, { schema })
const { http, db, ctx, email } = app
const meta = { ipHash: null, userAgent: 'vitest', requestId: randomUUID(), route: 'test' }

interface Admin {
  id: string
  tg: number
  username: string
  password: string
  token: string
}

let ipSeq = 0
/** A fresh source address per sign-in start, so the per-connection limit never gets in the way */
const nextIp = () => {
  ipSeq += 1
  return `10.77.${(ipSeq >> 8) & 255}.${ipSeq & 255}`
}

async function adminRow(role: string, extra: Partial<typeof adminUsers.$inferInsert> = {}, a = app) {
  const tg = telegramId()
  const password = `pw-${randomUUID()}`
  const [row] = await a.db
    .insert(adminUsers)
    .values({ name: `${role} hard`, username: `hd_${tg}`, telegramId: tg, telegramUsername: `hd${tg}`, role, passwordHash: await hashPassword(password), lastLoginAt: new Date(), ...extra })
    .returning()
  return { row: row!, tg, password }
}

async function signIn(r: { row: { id: string; username: string | null }; tg: number; password: string }, a = app): Promise<Admin> {
  const ticket = await issueTicket(a.ctx, r.row.id, r.tg)
  const res = await a.http.post('/admin/v1/auth/ticket').send({ ticket, initData: initData({ id: r.tg }) })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return { id: r.row.id, tg: r.tg, username: r.row.username ?? '', password: r.password, token: res.body.token as string }
}

async function makeAdmin(role: string, extra: Partial<typeof adminUsers.$inferInsert> = {}): Promise<Admin> {
  return signIn(await adminRow(role, extra))
}

const auth = (a: Admin) => ({ authorization: `Bearer ${a.token}` })
const post = (a: Admin, path: string, body: object = {}) => http.post(path).set(auth(a)).send(body)
const put = (a: Admin, path: string, body: object) => http.put(path).set(auth(a)).send(body)

/** A role made directly in the table (the guards on making roles are tested in roles.test.ts) */
async function roleWith(permissions: string[]): Promise<string> {
  const key = `hard_${randomUUID().slice(0, 8)}`
  await db.insert(adminRoles).values({ key, name: `Hard ${key}`, description: 'test', permissions })
  invalidateRoles(ctx)
  return key
}

async function setEmail(on: boolean, by: string) {
  await saveIntegration(ctx, by, 'zeptomail', on ? { secrets: { token: `zepto-${randomUUID()}` }, config: { fromAddress: 'admin@raffwin.example' }, enabled: true } : { enabled: false }, meta)
  invalidateIntegrations(ctx)
}

describe('acting on an admin needs everything their role holds (carry-forward 8)', () => {
  it('reset-password, disable and enable are refused for an admin who outranks the actor', async () => {
    const manager = await makeAdmin(await roleWith(['admins.manage', 'overview.read']))
    const target = await adminRow(await roleWith(['payments.manage', 'overview.read']))
    expect((await post(manager, `/admin/v1/admins/${target.row.id}/reset-password`)).status).toBe(403)
    expect((await post(manager, `/admin/v1/admins/${target.row.id}/disable`)).status).toBe(403)
    await db.update(adminUsers).set({ status: 'disabled' }).where(eq(adminUsers.id, target.row.id))
    expect((await post(manager, `/admin/v1/admins/${target.row.id}/enable`)).status).toBe(403)
    const [after] = await db.select().from(adminUsers).where(eq(adminUsers.id, target.row.id))
    expect(after?.passwordHash).toBe(target.row.passwordHash)
  })

  it('an admin the actor covers can be reset, and the reset uses up a pending enrol', async () => {
    const manager = await makeAdmin(await roleWith(['admins.manage', 'overview.read']))
    const target = await adminRow(await roleWith(['overview.read']), { enrolAllowed: true })
    const res = await post(manager, `/admin/v1/admins/${target.row.id}/reset-password`)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const [after] = await db.select().from(adminUsers).where(eq(adminUsers.id, target.row.id))
    expect(after?.enrolAllowed).toBe(false)
  })
})

describe('editing or archiving a role needs everything it holds (carry-forward 9)', () => {
  it('a role manager cannot strip or archive a role holding what they lack; a super admin can', async () => {
    const boss = await makeAdmin(SUPER_ADMIN_ROLE)
    const editor = await makeAdmin(await roleWith(['roles.manage', 'overview.read']))
    const strong = await roleWith(['payments.manage', 'overview.read'])
    const body = { name: `Weakened ${strong}`, description: 'less', permissions: ['overview.read'] }
    expect((await put(editor, `/admin/v1/roles/${strong}`, body)).status).toBe(403)
    expect((await post(editor, `/admin/v1/roles/${strong}/archive`, { reason: 'tidy up' })).status).toBe(403)
    const [unchanged] = await db.select().from(adminRoles).where(eq(adminRoles.key, strong))
    expect(unchanged?.permissions).toEqual(['payments.manage', 'overview.read'])
    expect((await put(boss, `/admin/v1/roles/${strong}`, body)).status).toBe(200)
    // A role the editor covers they may still change
    const weak = await roleWith(['overview.read'])
    expect((await put(editor, `/admin/v1/roles/${weak}`, { name: `Renamed ${weak}`, description: 'x', permissions: [] })).status).toBe(200)
  })
})

describe('assigning a role checks the stored role, not the cache (ADM-5)', () => {
  it('a role widened behind the cache cannot be given by someone who lacks what it gained', async () => {
    const manager = await makeAdmin(await roleWith(['admins.manage', 'overview.read']))
    const key = await roleWith(['overview.read'])
    // Cached as it was; then another process widens it (no invalidation reaches this one)
    expect((await roleEntry(ctx, key))?.permissions.has('payments.manage')).toBe(false)
    await db.update(adminRoles).set({ permissions: ['overview.read', 'payments.manage'] }).where(eq(adminRoles.key, key))
    const created = await post(manager, '/admin/v1/admins', { name: 'New One', username: `n_${randomUUID().slice(0, 8)}`, email: `n${randomUUID().slice(0, 8)}@example.com`, role: key })
    expect(created.status, JSON.stringify(created.body)).toBe(403)
    const other = await adminRow(await roleWith(['overview.read']))
    const moved = await put(manager, `/admin/v1/admins/${other.row.id}/role`, { role: key, reason: 'testing the stored role' })
    expect(moved.status, JSON.stringify(moved.body)).toBe(403)
  })
})

describe('codes never in subjects, and stored subjects masked (carry-forward 10)', () => {
  it('the browser sign-in code email has no code in its subject or its record', async () => {
    const boss = await adminRow(SUPER_ADMIN_ROLE)
    await setEmail(true, boss.row.id)
    try {
      const a = await adminRow('viewer', { telegramId: null, telegramUsername: null, email: `code_${randomUUID().slice(0, 6)}@example.com` })
      const s = await http.post('/admin/v1/auth/web/start').set('x-forwarded-for', nextIp()).send({ master: MASTER, username: a.row.username, password: a.password })
      expect(s.status, JSON.stringify(s.body)).toBe(200)
      expect(s.body.method).toBe('email')
      const sent = email.last(a.row.email!)
      expect(sent?.subject).not.toMatch(/\d{6}/)
      const [record] = await db.select().from(outboundMessages).where(and(eq(outboundMessages.adminId, a.row.id), eq(outboundMessages.purpose, 'admin_code')))
      expect(record?.subject).not.toMatch(/\d{6}/)
      expect(record?.body).not.toMatch(/\d{6}/)
    } finally {
      await setEmail(false, boss.row.id)
    }
  })

  it('a subject that carries a code is stored masked', async () => {
    const boss = await adminRow(SUPER_ADMIN_ROLE)
    await setEmail(true, boss.row.id)
    try {
      const refId = randomUUID()
      await emailAdmin(ctx, { adminId: boss.row.id, to: 'mask@example.com', subject: 'Code 482913 inside', text: 'Body 482913', purpose: 'other', refType: 'test', refId })
      const [record] = await db.select().from(outboundMessages).where(eq(outboundMessages.refId, refId))
      expect(record?.subject).toBe('Code •••••• inside')
    } finally {
      await setEmail(false, boss.row.id)
    }
  })
})

describe('staging never answers with devCode (carry-forward 11)', () => {
  it('the own-email code is NOT_READY while email is off, with no devCode', async () => {
    const stgSchema = await isolatedSchema('adm_hard_stg')
    const staging = testApp({ NODE_ENV: 'staging', PUBLIC_APP_URL: 'https://raffwin.example' }, { schema: stgSchema })
    const a = await signIn(await adminRow('viewer', {}, staging), staging)
    const res = await staging.http.post('/admin/v1/me/email/start').set(auth(a)).send({ email: `new_${randomUUID().slice(0, 6)}@example.com`, password: a.password })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('NOT_READY')
    expect(res.body).not.toHaveProperty('devCode')
  })
})

describe('password and code checks behind a session are limited per admin (ADM-2)', () => {
  it('the fifth wrong answer ends the session, and the checks stay closed for the hour', async () => {
    const secret = newTotpSecret()
    const r = await adminRow('viewer', { totpSecretEnc: sealSecret(ctx, secret), totpConfirmedAt: new Date() })
    const a = await signIn(r)
    for (let i = 0; i < 3; i++) {
      expect((await post(a, '/admin/v1/me/password', { current: `guess-${i}`, next: 'a-new-long-password-1' })).status).toBe(400)
    }
    expect((await post(a, '/admin/v1/me/totp/disable', { password: a.password, code: '000000' === totpCode(secret, totpStep(ctx.now())) ? '111111' : '000000' })).status).toBe(400)
    const fifth = await post(a, '/admin/v1/me/email/start', { email: 'x@example.com', password: 'wrong-password-here' })
    expect(fifth.status).toBe(400)
    // That session is over
    expect((await http.get('/admin/v1/me').set(auth(a))).status).toBe(401)
    const [session] = await db.select().from(adminSessions).where(eq(adminSessions.adminId, a.id))
    expect(session?.revokedAt).not.toBeNull()
    // A new session finds the checks closed, even with the right answers
    const again = await signIn(r)
    const closed = await post(again, '/admin/v1/me/totp/disable', { password: a.password, code: totpCode(secret, totpStep(ctx.now())) })
    expect(closed.status).toBe(429)
    const [still] = await db.select().from(adminUsers).where(eq(adminUsers.id, a.id))
    expect(still?.totpConfirmedAt).not.toBeNull()
  })
})

describe('the one enrol of admin:reset-2fa is used up by any sign-in (ADM-3)', () => {
  it('after an email sign-in, with email then off, the next start is NOT_READY, not enrol', async () => {
    const boss = await adminRow(SUPER_ADMIN_ROLE)
    const a = await adminRow('finance', { telegramId: null, telegramUsername: null, email: `en_${randomUUID().slice(0, 6)}@example.com` })
    await resetSecondFactor(ctx, a.row.id, 'lost phone')
    await setEmail(true, boss.row.id)
    try {
      const s = await http.post('/admin/v1/auth/web/start').set('x-forwarded-for', nextIp()).send({ master: MASTER, username: a.row.username, password: a.password })
      expect(s.body.method).toBe('email')
      const v = await http.post('/admin/v1/auth/web/verify').set('x-forwarded-for', nextIp()).send({ challengeId: s.body.challengeId, code: email.codeFor(a.row.email!) })
      expect(v.status, JSON.stringify(v.body)).toBe(200)
      const [after] = await db.select().from(adminUsers).where(eq(adminUsers.id, a.row.id))
      expect(after?.enrolAllowed).toBe(false)
    } finally {
      await setEmail(false, boss.row.id)
    }
    const s2 = await http.post('/admin/v1/auth/web/start').set('x-forwarded-for', nextIp()).send({ master: MASTER, username: a.row.username, password: a.password })
    expect(s2.status).toBe(409)
    expect(s2.body.error.code).toBe('NOT_READY')
    expect(s2.body).not.toHaveProperty('enrol')
  })
})

describe('an old Telegram reset link needs the authenticator when the admin has one', () => {
  it('refuses without a code, burns nothing on the first wrong one, and works with the right one', async () => {
    const secret = newTotpSecret()
    const a = await adminRow('finance', { totpSecretEnc: sealSecret(ctx, secret), totpConfirmedAt: new Date() })
    const started = await startPasswordReset(ctx, a.tg)
    expect(started.kind).toBe('ok')
    const token = started.kind === 'ok' ? started.token : ''
    const body = { token, initData: initData({ id: a.tg }), password: 'a-brand-new-password-9' }
    const none = await http.post('/admin/v1/auth/reset').send(body)
    expect(none.status).toBe(403)
    expect(none.body.error.code).toBe('TOTP_REQUIRED')
    const right = totpCode(secret, totpStep(ctx.now()))
    const wrong = await http.post('/admin/v1/auth/reset').send({ ...body, totp: right === '000000' ? '111111' : '000000' })
    expect(wrong.body.error.code).toBe('TOTP_REQUIRED')
    const ok = await http.post('/admin/v1/auth/reset').send({ ...body, totp: right })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(ok.body).toEqual({ passwordChanged: true, masterChanged: false })
  })
})

describe('Telegram reach on the Overview counts Telegram players only (SRV-1)', () => {
  it('a web-only player is not reachable on Telegram', async () => {
    const boss = await makeAdmin(SUPER_ADMIN_ROLE)
    const before = (await http.get('/admin/v1/overview').set(auth(boss))).body.bot.reachable as number
    await webMember(app)
    const after = await http.get('/admin/v1/overview').set(auth(boss))
    expect(after.status).toBe(200)
    expect(after.body.bot.reachable).toBe(before)
    const allActive = await db.select({ id: users.id }).from(users).where(eq(users.status, 'active'))
    expect(after.body.bot.reachable).toBeLessThan(allActive.length)
  })
})
