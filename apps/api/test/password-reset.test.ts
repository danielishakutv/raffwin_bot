/**
 * Forgotten passwords (15 Dec): reset through the bound Telegram account,
 * and (spec 4.1, 8.4.4) by an emailed link, with an authenticator code
 * whenever the admin has one. Runs in schemas of its own, because a master
 * reset writes the one master row that other files' sign-in tests would
 * otherwise read, and the email part switches email on.
 */
import { eq } from 'drizzle-orm'
import type { Transformer } from 'grammy'
import { pino } from 'pino'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { masterHashOf, startPasswordReset } from '../src/admin/password-reset'
import { hashPassword, issueTicket, verifyPassword } from '../src/admin/session'
import { ADMIN_RESET_CALLBACK } from '../src/bot/admin-login'
import { createBot } from '../src/bot/bot'
import { issueRecoveryCodes, sealSecret } from '../src/admin/totp'
import { adminLoginFlows, adminPasswordResets, adminUsers, auditLog } from '../src/db/schema'
import { newTotpSecret, totpCode, totpStep } from '../src/lib/admin-crypto'
import { saveIntegration } from '../src/services/integrations'
import { BOT_TOKEN, initData, isolatedSchema, telegramId, testApp } from './helpers'

const MASTER = 'old-master-password-2026'
const schema = await isolatedSchema('reset')
const { http, db, ctx, clock } = testApp({ ADMIN_MASTER_PASSWORD_HASH: await hashPassword(MASTER), ADMIN_BOT_COMMAND: 'staffdesk' }, { schema })
const told: { chatId: number; text: string }[] = []
ctx.sendTelegram = async (chatId, text) => {
  told.push({ chatId, text })
}

/** The bot, its Telegram calls recorded and never sent */
function harness() {
  const calls: { method: string; payload: Record<string, unknown> }[] = []
  const transformer: Transformer = async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> })
    const result = method === 'sendMessage' ? { message_id: calls.length, date: 0, chat: { id: (payload as { chat_id: number }).chat_id, type: 'private' }, text: '' } : true
    return { ok: true, result } as never
  }
  const bot = createBot({
    token: BOT_TOKEN,
    appUrl: 'https://raffwintest.example/',
    envLabel: 'test',
    log: pino({ level: 'silent' }),
    app: ctx,
    testing: { botInfo: { id: 1, is_bot: true, first_name: 'Raffle Win', username: 'raffwin_test_bot', can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: true, has_topics_enabled: false, allows_users_to_create_topics: false, can_manage_bots: false, supports_join_request_queries: false }, transformer },
  })
  let id = 1
  const from = (tg: number) => ({ id: tg, is_bot: false, first_name: 'Ada' })
  const chat = (tg: number) => ({ id: tg, type: 'private', first_name: 'Ada' })
  const command = (tg: number, text: string) =>
    bot.handleUpdate({ update_id: (id += 1), message: { message_id: (id += 1), date: Math.floor(Date.now() / 1000), chat: chat(tg), from: from(tg), text, entities: [{ type: 'bot_command', offset: 0, length: text.length }] } } as never)
  const press = (tg: number, data: string) =>
    bot.handleUpdate({ update_id: (id += 1), callback_query: { id: String((id += 1)), from: from(tg), chat_instance: 'x', data, message: { message_id: 1, date: 0, chat: chat(tg), text: '' } } } as never)
  const sent = () => calls.filter((c) => c.method === 'sendMessage')
  return { command, press, sent }
}

async function adminAt(role: 'super_admin' | 'finance', password = 'admin-password-old') {
  const tg = telegramId()
  const [a] = await db
    .insert(adminUsers)
    .values({ name: `Ada ${tg}`, username: `adm_${tg}`, telegramUsername: `ada${tg}`, telegramId: tg, role, passwordHash: await hashPassword(password) })
    .returning()
  return { ...a!, tg }
}

/**
 * A reset link of the old Telegram kind. The bot button no longer mints them
 * (resets go by email, WEB-10), but links minted before that keep working
 * until they expire, so the service and its routes are still tested.
 * startPasswordReset is all the old button did.
 */
async function linkFor(tg: number): Promise<string> {
  const started = await startPasswordReset(ctx, tg)
  expect(started.kind).toBe('ok')
  return started.kind === 'ok' ? started.token : ''
}

/** A signed-in admin session, to show the reset ends it */
async function signedIn(adminId: string, tg: number) {
  const res = await http.post('/admin/v1/auth/ticket').send({ ticket: await issueTicket(ctx, adminId, tg), initData: initData({ id: tg }) })
  expect(res.status).toBe(200)
  return { authorization: `Bearer ${res.body.token as string}` }
}

describe('the old bot button "Forgot a password?"', () => {
  it('mints no link and points to the email reset on the admin site', async () => {
    const bot = harness()
    const a = await adminAt('finance')
    const before = await db.select().from(adminPasswordResets).where(eq(adminPasswordResets.adminId, a.id))
    await bot.press(a.tg, ADMIN_RESET_CALLBACK)
    const reply = bot.sent().at(-1)!.payload
    expect(String(reply.text)).toContain('Admin password resets now go by email')
    // No token anywhere in the reply (it used to ride in ?admin_reset=, which access logs keep)
    expect(JSON.stringify(reply)).not.toContain('admin_reset')
    expect(JSON.stringify(reply.reply_markup ?? {})).not.toContain('web_app')
    expect(await db.select().from(adminPasswordResets).where(eq(adminPasswordResets.adminId, a.id))).toHaveLength(before.length)
  })
})

describe('password reset through Telegram (links minted before the button moved to email)', () => {
  it('a one-time link sets a new password, signs everything out and tells the admins', async () => {
    const bot = harness()
    const other = await adminAt('super_admin')
    const a = await adminAt('finance')
    const session = await signedIn(a.id, a.tg)
    // Locked out of the bot sign-in by wrong answers
    await db.insert(adminLoginFlows).values({ telegramId: a.tg, chatId: a.tg, step: 'idle', failedCount: 3, lockedUntil: new Date(Date.now() + 3_600_000), expiresAt: new Date() })

    // The bot sign-in command is retired with the web app (spec 3.6): it gets the move notice and no prompt.
    // The "Forgot a password?" button mints nothing now (E2E-4, WEB-10); a link it made before still completes.
    await bot.command(a.tg, '/staffdesk')
    const prompt = bot.sent().at(-1)!.payload
    expect(JSON.stringify(prompt.reply_markup)).not.toContain(ADMIN_RESET_CALLBACK)
    const token = await linkFor(a.tg)

    // The link shows who it is for, to that Telegram account only
    const check = await http.post('/admin/v1/auth/reset/check').send({ token, initData: initData({ id: a.tg }) })
    expect(check.status, JSON.stringify(check.body)).toBe(200)
    expect(check.body).toMatchObject({ username: a.username, canResetMaster: false, live: false })
    expect((await http.post('/admin/v1/auth/reset/check').send({ token, initData: initData({ id: other.tg }) })).status).toBe(401)

    // Too short, the same as now, or a master password from a non-super admin: refused
    expect((await http.post('/admin/v1/auth/reset').send({ token, initData: initData({ id: a.tg }), password: 'short' })).status).toBe(400)
    expect((await http.post('/admin/v1/auth/reset').send({ token, initData: initData({ id: a.tg }), password: 'admin-password-old' })).status).toBe(400)
    expect((await http.post('/admin/v1/auth/reset').send({ token, initData: initData({ id: a.tg }), master: 'a-new-master-password' })).status).toBe(403)

    const done = await http.post('/admin/v1/auth/reset').send({ token, initData: initData({ id: a.tg }), password: '  brand-new-password-1  ' })
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(done.body).toEqual({ passwordChanged: true, masterChanged: false })
    const [after] = await db.select().from(adminUsers).where(eq(adminUsers.id, a.id))
    expect(await verifyPassword(after!.passwordHash, 'brand-new-password-1')).toBe(true)
    // Signed out everywhere, lockout cleared, the link used up
    expect((await http.get('/admin/v1/me').set(session)).status).toBe(401)
    // A password-only reset leaves a bot sign-in lockout running: no extra guesses at the unchanged master
    const [flow] = await db.select().from(adminLoginFlows).where(eq(adminLoginFlows.telegramId, a.tg))
    expect(flow?.lockedUntil).not.toBeNull()
    expect((await http.post('/admin/v1/auth/reset').send({ token, initData: initData({ id: a.tg }), password: 'another-password-22' })).status).toBe(401)
    // The admin and the other super admin were told; the master is unchanged
    expect(told.some((t) => t.chatId === a.tg && t.text.includes('admin password was reset'))).toBe(true)
    expect(told.some((t) => t.chatId === other.tg && t.text.includes('reset their admin password'))).toBe(true)
    expect(await verifyPassword(await masterHashOf(ctx), MASTER)).toBe(true)
    const audit = await db.select().from(auditLog).where(eq(auditLog.action, 'admin.password.self_reset'))
    expect(audit.some((r) => r.targetId === a.id)).toBe(true)
  })

  it('lets a super admin set a new master password, which replaces the one in .env everywhere', async () => {
    const boss = await adminAt('super_admin')
    const colleague = await adminAt('finance')
    await db.insert(adminLoginFlows).values({ telegramId: boss.tg, chatId: boss.tg, step: 'idle', failedCount: 0, lockedUntil: new Date(Date.now() + 3_600_000), expiresAt: new Date() })
    await bot.command(boss.tg, '/staffdesk')
    const token = await linkFor(boss.tg)
    expect((await http.post('/admin/v1/auth/reset/check').send({ token, initData: initData({ id: boss.tg }) })).body.canResetMaster).toBe(true)

    const done = await http.post('/admin/v1/auth/reset').send({ token, initData: initData({ id: boss.tg }), master: 'the-new-master-2026' })
    expect(done.body).toEqual({ passwordChanged: false, masterChanged: true })
    const hash = await masterHashOf(ctx)
    expect(await verifyPassword(hash, 'the-new-master-2026')).toBe(true)
    expect(await verifyPassword(hash, MASTER)).toBe(false)
    // The admin's own password is unchanged, and the other admins are told to ask for the new master
    const [after] = await db.select().from(adminUsers).where(eq(adminUsers.id, boss.id))
    expect(await verifyPassword(after!.passwordHash, 'admin-password-old')).toBe(true)
    // A new master ends the lockout: guesses at the old one are worthless now
    const [flow] = await db.select().from(adminLoginFlows).where(eq(adminLoginFlows.telegramId, boss.tg))
    expect(flow).toMatchObject({ failedCount: 0, lockedUntil: null })
    expect(told.some((t) => t.chatId === colleague.tg && t.text.includes('master password was changed'))).toBe(true)

    // The browser sign-in now takes the new master, not the old
    const webOld = await http.post('/admin/v1/auth/web/start').send({ master: MASTER, username: boss.username, password: 'admin-password-old' })
    const webNew = await http.post('/admin/v1/auth/web/start').send({ master: 'the-new-master-2026', username: boss.username, password: 'admin-password-old' })
    expect(webOld.status).toBe(401)
    expect(webNew.status, JSON.stringify(webNew.body)).toBe(200)
  })

  it('refuses links that expired, that a non-admin asks for, past 3 an hour, and for an account at risk', async () => {
    const a = await adminAt('finance')
    const token = await linkFor(a.tg)
    clock.advance(16 * 60)
    expect((await http.post('/admin/v1/auth/reset').send({ token, initData: initData({ id: a.tg }), password: 'brand-new-password-1' })).status).toBe(401)
    clock.advance(-16 * 60)

    expect(await startPasswordReset(ctx, telegramId())).toEqual({ kind: 'not_admin' })
    expect((await startPasswordReset(ctx, a.tg)).kind).toBe('ok')
    expect((await startPasswordReset(ctx, a.tg)).kind).toBe('ok')
    expect(await startPasswordReset(ctx, a.tg)).toEqual({ kind: 'too_many' })
    expect(await db.select().from(adminPasswordResets).where(eq(adminPasswordResets.adminId, a.id))).toHaveLength(3)

    const risky = await adminAt('finance')
    await db.update(adminUsers).set({ riskFlaggedAt: new Date() }).where(eq(adminUsers.id, risky.id))
    expect(await startPasswordReset(ctx, risky.tg)).toEqual({ kind: 'at_risk' })
  })

  it('does nothing where admin sign-in is switched off (no master password anywhere)', async () => {
    const off = testApp({ ADMIN_BOT_COMMAND: 'staffdesk' }, { schema: await isolatedSchema('reset_off') })
    const tg = telegramId()
    await off.db.insert(adminUsers).values({ name: 'Off', username: `off_${tg}`, telegramId: tg, role: 'super_admin', passwordHash: await hashPassword('admin-password-old') })
    expect(await startPasswordReset(off.ctx, tg)).toEqual({ kind: 'signin_off' })
    expect(await masterHashOf(off.ctx)).toBeNull()
  })
})

describe('password reset by email', () => {
  const ADMIN_URL = 'https://admin.raffwintest.example/'
  let mail: ReturnType<typeof testApp>
  beforeAll(async () => {
    mail = testApp({ ADMIN_MASTER_PASSWORD_HASH: await hashPassword(MASTER), ADMIN_APP_URL: ADMIN_URL }, { schema: await isolatedSchema('reset_email') })
    const [owner] = await mail.db.insert(adminUsers).values({ name: 'Owner', username: `own_${telegramId()}`, role: 'super_admin', passwordHash: await hashPassword('owner-password-1') }).returning()
    await saveIntegration(mail.ctx, owner!.id, 'zeptomail', { secrets: { token: 'test-zepto-token' }, config: { fromAddress: 'admin@raffwin.example' }, enabled: true }, {
      ipHash: null,
      userAgent: null,
      requestId: 'test',
      route: 'test',
    })
  })

  async function emailAdmin(opts: { role?: 'super_admin' | 'finance'; totp?: boolean } = {}) {
    const tg = telegramId()
    const secret = newTotpSecret()
    const [a] = await mail.db
      .insert(adminUsers)
      .values({
        name: `Mail ${tg}`,
        username: `mail_${tg}`,
        email: `mail_${tg}@example.com`,
        role: opts.role ?? 'finance',
        passwordHash: await hashPassword('admin-password-old'),
        ...(opts.totp ? { totpSecretEnc: sealSecret(mail.ctx, secret), totpConfirmedAt: new Date() } : {}),
      })
      .returning()
    const recoveryCodes = opts.totp ? await mail.db.transaction((tx) => issueRecoveryCodes(tx, a!.id, new Date())) : []
    return { ...a!, email: a!.email as string, secret, recoveryCodes }
  }

  /** Asks for a link and returns its token, once the background send has happened */
  async function linkFor(a: { username: string | null; email: string }): Promise<string> {
    const before = mail.email.sent.length
    const res = await mail.http.post('/admin/v1/auth/reset/request').send({ username: a.username })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true })
    await vi.waitFor(() => expect(mail.email.sent.length).toBeGreaterThan(before), { timeout: 5000 })
    const sent = mail.email.last(a.email)
    const url = /https:\/\/\S+#t=([A-Za-z0-9_-]+)/.exec(sent?.text ?? '')
    expect(url?.[0]).toMatch(/^https:\/\/admin\.raffwintest\.example\/reset#t=/)
    return url?.[1] as string
  }

  it('answers 200 whoever is named, and sends nothing for an unknown name', async () => {
    const before = mail.email.sent.length
    const res = await mail.http.post('/admin/v1/auth/reset/request').send({ username: 'nobody_by_that_name' })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(mail.email.sent.length).toBe(before)
  })

  it('without an authenticator: the link sets a new password once, signs out, and proves the email', async () => {
    const a = await emailAdmin()
    const token = await linkFor(a)
    const check = await mail.http.post('/admin/v1/auth/reset/check').send({ token })
    expect(check.status, JSON.stringify(check.body)).toBe(200)
    expect(check.body).toMatchObject({ username: a.username, needsTotp: false, canResetMaster: false })
    const done = await mail.http.post('/admin/v1/auth/reset/complete').send({ token, password: 'brand-new-password-1' })
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(done.body).toMatchObject({ passwordChanged: true, masterChanged: false })
    const [row] = await mail.db.select().from(adminUsers).where(eq(adminUsers.id, a.id))
    expect(await verifyPassword(row!.passwordHash, 'brand-new-password-1')).toBe(true)
    expect(row!.emailVerifiedAt).not.toBeNull()
    expect((await mail.http.post('/admin/v1/auth/reset/complete').send({ token, password: 'another-password-22' })).status).toBe(401)
    // A finance admin cannot set the master password
    const b = await emailAdmin()
    const t2 = await linkFor(b)
    expect((await mail.http.post('/admin/v1/auth/reset/complete').send({ token: t2, master: 'a-new-master-password-1' })).status).toBe(403)
  })

  it('with an authenticator: a code (or a recovery code) is required, and a super admin may then change the master', async () => {
    const a = await emailAdmin({ role: 'super_admin', totp: true })
    const token = await linkFor(a)
    expect((await mail.http.post('/admin/v1/auth/reset/check').send({ token })).body).toMatchObject({ needsTotp: true, canResetMaster: true })
    const missing = await mail.http.post('/admin/v1/auth/reset/complete').send({ token, password: 'brand-new-password-1' })
    expect(missing.status).toBe(403)
    expect(missing.body.error.code).toBe('TOTP_REQUIRED')
    const now = totpStep(Date.now())
    const wrongCode = [totpCode(a.secret, now - 1), totpCode(a.secret, now), totpCode(a.secret, now + 1)].includes('000000') ? '999999' : '000000'
    expect((await mail.http.post('/admin/v1/auth/reset/complete').send({ token, password: 'brand-new-password-1', totp: wrongCode })).body.error.code).toBe('TOTP_REQUIRED')
    const done = await mail.http
      .post('/admin/v1/auth/reset/complete')
      .send({ token, password: 'brand-new-password-1', master: 'a-new-master-password-1', totp: totpCode(a.secret, now) })
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect(done.body).toMatchObject({ passwordChanged: true, masterChanged: true })
    expect(await verifyPassword(await masterHashOf(mail.ctx), 'a-new-master-password-1')).toBe(true)

    // A recovery code stands in for the authenticator, once
    const b = await emailAdmin({ totp: true })
    const t2 = await linkFor(b)
    const viaRecovery = await mail.http.post('/admin/v1/auth/reset/complete').send({ token: t2, password: 'brand-new-password-2', recoveryCode: b.recoveryCodes[0] })
    expect(viaRecovery.status, JSON.stringify(viaRecovery.body)).toBe(200)
  })
})
