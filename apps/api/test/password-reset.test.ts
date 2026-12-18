/**
 * Forgotten passwords (15 Dec): reset through the bound Telegram account.
 * Runs in a schema of its own, because a master reset writes the one master
 * row that other files' sign-in tests would otherwise read.
 */
import { eq } from 'drizzle-orm'
import type { Transformer } from 'grammy'
import { pino } from 'pino'
import { describe, expect, it } from 'vitest'
import { masterHashOf } from '../src/admin/password-reset'
import { hashPassword, issueTicket, verifyPassword } from '../src/admin/session'
import { ADMIN_RESET_CALLBACK } from '../src/bot/admin-login'
import { createBot } from '../src/bot/bot'
import { adminLoginFlows, adminPasswordResets, adminUsers, auditLog } from '../src/db/schema'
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
  /** The reset token on the last "Reset password" button */
  const resetToken = () => {
    const markup = sent().at(-1)?.payload.reply_markup as { inline_keyboard: { web_app?: { url: string } }[][] } | undefined
    const url = markup?.inline_keyboard[0]?.[0]?.web_app?.url
    return url ? new URL(url).searchParams.get('admin_reset') : null
  }
  return { command, press, sent, resetToken }
}

async function adminAt(role: 'super_admin' | 'finance', password = 'admin-password-old') {
  const tg = telegramId()
  const [a] = await db
    .insert(adminUsers)
    .values({ name: `Ada ${tg}`, username: `adm_${tg}`, telegramUsername: `ada${tg}`, telegramId: tg, role, passwordHash: await hashPassword(password) })
    .returning()
  return { ...a!, tg }
}

/** A signed-in admin session, to show the reset ends it */
async function signedIn(adminId: string, tg: number) {
  const res = await http.post('/admin/v1/auth/ticket').send({ ticket: await issueTicket(ctx, adminId, tg), initData: initData({ id: tg }) })
  expect(res.status).toBe(200)
  return { authorization: `Bearer ${res.body.token as string}` }
}

describe('password reset through Telegram', () => {
  it('sends a one-time link from "Forgot a password?", sets a new password, signs everything out and tells the admins', async () => {
    const bot = harness()
    const other = await adminAt('super_admin')
    const a = await adminAt('finance')
    const session = await signedIn(a.id, a.tg)
    // Locked out of the bot sign-in by wrong answers
    await db.insert(adminLoginFlows).values({ telegramId: a.tg, chatId: a.tg, step: 'idle', failedCount: 3, lockedUntil: new Date(Date.now() + 3_600_000), expiresAt: new Date() })

    // The bot sign-in command is retired with the web app (spec 3.6): it gets the move notice and no prompt,
    // but a "Forgot a password?" button already in a chat still works (spec 4.1)
    await bot.command(a.tg, '/staffdesk')
    const prompt = bot.sent().at(-1)!.payload
    expect(JSON.stringify(prompt.reply_markup)).not.toContain(ADMIN_RESET_CALLBACK)
    await bot.press(a.tg, ADMIN_RESET_CALLBACK)
    const token = bot.resetToken()
    expect(token).toBeTruthy()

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
    const bot = harness()
    const boss = await adminAt('super_admin')
    const colleague = await adminAt('finance')
    await db.insert(adminLoginFlows).values({ telegramId: boss.tg, chatId: boss.tg, step: 'idle', failedCount: 0, lockedUntil: new Date(Date.now() + 3_600_000), expiresAt: new Date() })
    await bot.command(boss.tg, '/staffdesk')
    await bot.press(boss.tg, ADMIN_RESET_CALLBACK)
    const token = bot.resetToken()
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
    const bot = harness()
    const a = await adminAt('finance')
    await bot.press(a.tg, ADMIN_RESET_CALLBACK)
    const token = bot.resetToken()
    clock.advance(16 * 60)
    expect((await http.post('/admin/v1/auth/reset').send({ token, initData: initData({ id: a.tg }), password: 'brand-new-password-1' })).status).toBe(401)
    clock.advance(-16 * 60)

    const stranger = telegramId()
    await bot.press(stranger, ADMIN_RESET_CALLBACK)
    expect(String(bot.sent().at(-1)!.payload.text)).toContain('not an admin')
    expect(bot.resetToken()).toBeNull()

    await bot.press(a.tg, ADMIN_RESET_CALLBACK)
    await bot.press(a.tg, ADMIN_RESET_CALLBACK)
    await bot.press(a.tg, ADMIN_RESET_CALLBACK)
    expect(String(bot.sent().at(-1)!.payload.text)).toContain('Too many')
    expect(await db.select().from(adminPasswordResets).where(eq(adminPasswordResets.adminId, a.id))).toHaveLength(3)

    const risky = await adminAt('finance')
    await db.update(adminUsers).set({ riskFlaggedAt: new Date() }).where(eq(adminUsers.id, risky.id))
    await bot.press(risky.tg, ADMIN_RESET_CALLBACK)
    expect(String(bot.sent().at(-1)!.payload.text)).toContain('at risk')
  })

  it('does nothing where admin sign-in is switched off (no master password anywhere)', async () => {
    const off = testApp({ ADMIN_BOT_COMMAND: 'staffdesk' }, { schema: await isolatedSchema('reset_off') })
    const tg = telegramId()
    await off.db.insert(adminUsers).values({ name: 'Off', username: `off_${tg}`, telegramId: tg, role: 'super_admin', passwordHash: await hashPassword('admin-password-old') })
    const { startPasswordReset } = await import('../src/admin/password-reset')
    expect(await startPasswordReset(off.ctx, tg)).toEqual({ kind: 'signin_off' })
    expect(await masterHashOf(off.ctx)).toBeNull()
  })
})
