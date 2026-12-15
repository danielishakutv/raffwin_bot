/**
 * Forgotten passwords (owner, 15 Dec): reset through the Telegram account that
 * is already bound to the admin, because that account is the trusted factor.
 *
 *   1. In the bot, under the admin sign-in prompt, "Forgot a password?".
 *      If that Telegram account is bound to an active admin, the bot sends a
 *      one-time "Reset password" button (15 minutes, at most 3 an hour).
 *   2. The button opens the Mini App. It must be the same Telegram account
 *      (fresh signed initData) and the unused link; then the admin sets a new
 *      admin password, and a super admin may also set a new master password.
 *
 * A reset ends every session of that admin, revokes their trusted devices
 * (as an admin-made reset does), and is written to the
 * audit log and as a security event. The bot tells the admin, every other
 * super admin, and on a master change every other admin, so a reset nobody
 * asked for is seen at once. An account two admins marked at risk cannot reset.
 *
 * The master password set here is stored (argon2id) in admin_master_secret and
 * replaces ADMIN_MASTER_PASSWORD_HASH from the server's .env from then on. With
 * no master password at all (admin sign-in switched off), there is no reset.
 * The bot sign-in lockout (wrong answers in a row) is cleared only by a new
 * master password, so a password-only reset gives no extra guesses at it.
 */
import { and, eq, gt, ne, sql } from 'drizzle-orm'
import type { Request } from 'express'
import type { AdminResetInfo } from '@raffwin/shared/admin-types'
import { resetCheckBody, resetCompleteBody } from '@raffwin/shared/admin-schemas'
import type { AppContext } from '../context'
import { adminLoginFlows, adminMasterSecret, adminPasswordResets, adminSessions, adminUsers, type AdminUserRow } from '../db/schema'
import { newRefreshToken, sha256Hex } from '../lib/crypto'
import { HttpError } from '../lib/http-error'
import { recordSecurityEvent } from '../lib/security-events'
import { readInitDataUser, verifyTelegramData } from '../lib/telegram-auth'
import { requestMeta } from '../http/middleware'
import type { Tx } from '../services/ledger'
import { appendAudit } from './audit'
import { revokeAllDevices } from './devices'
import { hashPassword, verifyPassword } from './session'

export const RESET_MINUTES = 15
const RESETS_PER_HOUR = 3

/** The master password's hash: the one set by a reset, else the server's .env value; null = admin sign-in is off. */
export async function masterHashOf(ctx: Pick<AppContext, 'db' | 'config'>): Promise<string | null> {
  const [row] = await ctx.db.select({ hash: adminMasterSecret.passwordHash }).from(adminMasterSecret).where(eq(adminMasterSecret.id, 'master'))
  return row?.hash ?? ctx.config.ADMIN_MASTER_PASSWORD_HASH ?? null
}

export type StartResetResult =
  | { kind: 'ok'; token: string; admin: AdminUserRow }
  | { kind: 'not_admin' | 'at_risk' | 'too_many' | 'signin_off' }

/** Step 1, from the bot: a one-time link for the admin bound to this Telegram account. */
export async function startPasswordReset(ctx: AppContext, telegramId: number): Promise<StartResetResult> {
  const now = ctx.now()
  const [admin] = await ctx.db.select().from(adminUsers).where(eq(adminUsers.telegramId, telegramId))
  const refuse = async (kind: 'not_admin' | 'at_risk' | 'too_many' | 'signin_off'): Promise<StartResetResult> => {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: kind === 'not_admin' ? 'medium' : 'high',
      category: 'admin',
      kind: `admin_reset_refused_${kind}`,
      ipHash: null,
      route: 'bot admin password reset',
      details: { telegramId, adminId: admin?.id ?? null },
      actionTaken: 'blocked',
    })
    return { kind }
  }
  // Admin sign-in switched off on this server (no master password at all): a reset must not switch it on
  if (!(await masterHashOf(ctx))) return refuse('signin_off')
  if (!admin || admin.status !== 'active') return refuse('not_admin')
  if (admin.riskFlaggedAt) return refuse('at_risk')
  const [recent] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(adminPasswordResets)
    .where(and(eq(adminPasswordResets.adminId, admin.id), gt(adminPasswordResets.createdAt, new Date(now - 3_600_000))))
  if ((recent?.n ?? 0) >= RESETS_PER_HOUR) return refuse('too_many')

  const token = newRefreshToken()
  await ctx.db.transaction(async (tx) => {
    await tx.insert(adminPasswordResets).values({ adminId: admin.id, telegramId, tokenHash: sha256Hex(token), expiresAt: new Date(now + RESET_MINUTES * 60_000) })
    await appendAudit(tx, { adminId: admin.id, action: 'admin.password.reset_link', targetType: 'admin', targetId: admin.id, after: { telegramId } })
  })
  return { kind: 'ok', token, admin }
}

const EXPIRED = 'This reset link has expired or was already used. In the bot, start the admin sign-in again and press "Forgot a password?".'

type Checked = { admin: AdminUserRow; resetId: string; telegramId: number }

/** The link and the Telegram account opening it must both be right; anything else is refused the same way. */
async function checkLink(ctx: AppContext, tx: Tx, req: Request, token: string, initData: string, lock: boolean): Promise<Checked> {
  const meta = requestMeta(ctx, req)
  const now = ctx.now()
  const verified = verifyTelegramData(initData, ctx.config.BOT_TOKEN, { maxAgeSeconds: ctx.config.INITDATA_MAX_AGE_SECONDS, now })
  const tg = verified.ok ? readInitDataUser(verified.fields) : null
  const refuse = async (kind: string, details: Record<string, unknown> = {}): Promise<never> => {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: 'high',
      category: 'admin',
      kind: `admin_reset_${kind}`,
      ipHash: meta.ipHash,
      route: meta.route,
      requestId: meta.requestId,
      details: { telegramId: tg?.id ?? null, ...details },
      actionTaken: 'blocked',
    })
    throw new HttpError('AUTH_INVALID', kind.startsWith('initdata') ? 'Open the reset button from the bot inside Telegram.' : EXPIRED)
  }
  if (!tg) return refuse(verified.ok ? 'initdata_no_user' : `initdata_${verified.reason}`)

  const q = tx.select().from(adminPasswordResets).where(eq(adminPasswordResets.tokenHash, sha256Hex(token)))
  const [reset] = lock ? await q.for('update') : await q
  if (!reset) return refuse('unknown_link')
  if (reset.usedAt) return refuse('link_used', { resetId: reset.id })
  if (reset.expiresAt.getTime() <= now) return refuse('link_expired', { resetId: reset.id })
  if (reset.telegramId !== tg.id) return refuse('other_account', { resetId: reset.id, adminId: reset.adminId })
  const [admin] = await tx.select().from(adminUsers).where(eq(adminUsers.id, reset.adminId))
  if (!admin || admin.status !== 'active' || admin.telegramId !== tg.id) return refuse('admin_unavailable', { resetId: reset.id, adminId: reset.adminId })
  if (admin.riskFlaggedAt) return refuse('at_risk', { resetId: reset.id, adminId: admin.id })
  return { admin, resetId: reset.id, telegramId: tg.id }
}

const infoOf = (ctx: AppContext, admin: AdminUserRow): AdminResetInfo => ({
  name: admin.name,
  username: admin.username,
  role: admin.role,
  canResetMaster: admin.role === 'super_admin',
  live: ctx.config.NODE_ENV === 'production',
  expiresInMinutes: RESET_MINUTES,
})

/** Step 2a: who the link is for, so the page can show the username (forgotten too, sometimes). */
export async function checkPasswordReset(ctx: AppContext, req: Request): Promise<AdminResetInfo> {
  const body = resetCheckBody.parse(req.body)
  const { admin } = await ctx.db.transaction((tx) => checkLink(ctx, tx, req, body.token, body.initData, false))
  return infoOf(ctx, admin)
}

/** Step 2b: the new password(s). Single use; everything signed in as this admin is signed out. */
export async function completePasswordReset(ctx: AppContext, req: Request): Promise<{ passwordChanged: boolean; masterChanged: boolean }> {
  const body = resetCompleteBody.parse(req.body)
  const meta = requestMeta(ctx, req)
  const now = new Date(ctx.now())
  const passwordHash = body.password ? await hashPassword(body.password) : null
  const masterHash = body.master ? await hashPassword(body.master) : null
  if (!(await masterHashOf(ctx))) throw new HttpError('NOT_READY', 'Admin sign-in is switched off on this server.')

  const result = await ctx.db.transaction(async (tx) => {
    const { admin, resetId, telegramId } = await checkLink(ctx, tx, req, body.token, body.initData, true)
    if (masterHash && admin.role !== 'super_admin') throw new HttpError('FORBIDDEN', 'Only a super admin can set the master password.', { master: 'Super admins only' })
    if (body.password && body.master && body.password === body.master) {
      throw new HttpError('INVALID_INPUT', 'Use a different password for the master password and your own.', { master: 'Same as your password' })
    }
    if (body.password && (await verifyPassword(admin.passwordHash, body.password))) {
      throw new HttpError('INVALID_INPUT', 'That is your current password. If you remember it, sign in with it.', { password: 'Same as now' })
    }

    await tx.update(adminPasswordResets).set({ usedAt: now }).where(eq(adminPasswordResets.id, resetId))
    // Any other unused link for this admin dies with this one
    await tx
      .update(adminPasswordResets)
      .set({ usedAt: now })
      .where(and(eq(adminPasswordResets.adminId, admin.id), ne(adminPasswordResets.id, resetId), sql`${adminPasswordResets.usedAt} is null`))
    await tx
      .update(adminUsers)
      .set({ ...(passwordHash ? { passwordHash } : {}), failedLogins: 0, lockedUntil: null, updatedAt: sql`now()` })
      .where(eq(adminUsers.id, admin.id))
    if (masterHash) {
      await tx
        .insert(adminMasterSecret)
        .values({ id: 'master', passwordHash: masterHash, changedByAdminId: admin.id, changedAt: now })
        .onConflictDoUpdate({ target: adminMasterSecret.id, set: { passwordHash: masterHash, changedByAdminId: admin.id, changedAt: now } })
    }
    // A lockout from wrong answers in the bot sign-in ends only with a new master password: after a
    // password-only reset, clearing it would hand out more guesses at the master, which did not change
    if (masterHash) {
      await tx
        .update(adminLoginFlows)
        .set({ step: 'idle', username: null, failedCount: 0, lockedUntil: null, updatedAt: sql`now()` })
        .where(eq(adminLoginFlows.telegramId, telegramId))
    }
    await tx.update(adminSessions).set({ revokedAt: now }).where(and(eq(adminSessions.adminId, admin.id), sql`${adminSessions.revokedAt} is null`))
    const devicesRevoked = await revokeAllDevices(tx, admin.id, 'password_reset', now)
    await appendAudit(tx, {
      adminId: admin.id,
      action: 'admin.password.self_reset',
      targetType: 'admin',
      targetId: admin.id,
      after: { via: 'telegram', passwordChanged: !!passwordHash, masterChanged: !!masterHash, devicesRevoked },
      ipHash: meta.ipHash,
    })
    return { admin, devicesRevoked }
  })

  await recordSecurityEvent(ctx.db, ctx.log, {
    severity: 'high',
    category: 'admin',
    kind: masterHash ? 'admin_master_password_reset' : 'admin_password_reset',
    ipHash: meta.ipHash,
    route: meta.route,
    requestId: meta.requestId,
    details: { adminId: result.admin.id, passwordChanged: !!passwordHash, masterChanged: !!masterHash, devicesRevoked: result.devicesRevoked },
  })
  await tellAdmins(ctx, result.admin, !!passwordHash, !!masterHash, now)
  return { passwordChanged: !!passwordHash, masterChanged: !!masterHash }
}

/** The admin, every other super admin, and on a master change every other admin hear about it at once. */
async function tellAdmins(ctx: AppContext, admin: AdminUserRow, password: boolean, master: boolean, at: Date): Promise<void> {
  const send = ctx.sendTelegram
  if (!send) {
    ctx.log.warn({ adminId: admin.id }, 'password reset done, but this server cannot send bot messages to tell the admins')
    return
  }
  const env = ctx.config.NODE_ENV === 'production' ? 'LIVE' : 'TEST'
  const time = at.toLocaleString('en-NG', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' })
  const what = [password ? 'admin password' : null, master ? `${env} master password` : null].filter(Boolean).join(' and the ')
  const who = `${admin.name}${admin.username ? ` (${admin.username})` : ''}`
  const others = await ctx.db.select().from(adminUsers).where(and(eq(adminUsers.status, 'active'), ne(adminUsers.id, admin.id)))

  const messages: { telegramId: number; text: string }[] = []
  if (admin.telegramId) {
    messages.push({
      telegramId: admin.telegramId,
      text: `${env}: your ${what} ${master && password ? 'were' : 'was'} reset at ${time} (Lagos) from this Telegram account. Every admin session and trusted device of yours was signed out. If this was not you, tell another super admin now.`,
    })
  }
  for (const o of others) {
    if (!o.telegramId) continue
    if (master) {
      messages.push({
        telegramId: o.telegramId,
        text: `${env}: the master password was changed by ${who} at ${time} (Lagos). Ask them for the new one before your next full sign-in.${o.role === 'super_admin' ? ' If this was not expected, mark the account at risk in the admin.' : ''}`,
      })
    } else if (o.role === 'super_admin') {
      messages.push({ telegramId: o.telegramId, text: `${env} security: ${who} reset their admin password through Telegram at ${time} (Lagos). If this was not expected, mark the account at risk in the admin.` })
    }
  }
  for (const m of messages) {
    try {
      await send(m.telegramId, m.text)
    } catch (error) {
      ctx.log.warn({ err: error, telegramId: m.telegramId, adminId: admin.id }, 'could not tell an admin about a password reset')
    }
  }
}
