/**
 * Forgotten passwords. Two forms of one flow:
 *
 * By email (17 Dec, spec 4.1 and 8.4.4), the web admin's form:
 *   1. "Forgot password?" posts the username (POST /auth/reset/request). The
 *      answer is always 200, whether or not the name exists; after it has gone
 *      out, an active admin who is not at risk and has an email gets a
 *      one-time link (15 minutes, at most 3 an hour) to
 *      <ADMIN_APP_URL>/reset#t=<token>. The token is in the fragment, so it
 *      never reaches a server log; only its sha256 is stored.
 *   2. The page posts the token (POST /auth/reset/check, then
 *      /auth/reset/complete). An admin with an authenticator must give a code
 *      from it or a recovery code; a super admin may set a new master password
 *      only with one of them. Five wrong codes burn the link.
 *
 * Through Telegram (owner, 15 Dec): reset through the Telegram account that
 * is already bound to the admin. Retired with the web app (review E2E-4,
 * WEB-10): "Forgot a password?" in the bot mints nothing now and points to the
 * email reset, because the web app cannot open the link it made. The completion
 * below stays only for a link already sent, which works for 15 minutes.
 *
 *   1. (retired) In the bot, "Forgot a password?" sent a one-time button
 *      (startPasswordReset, 15 minutes, at most 3 an hour).
 *   2. The button opened the Mini App. It must be the same Telegram account
 *      (fresh signed initData) and the unused link, plus a code from the
 *      authenticator when the admin has one (spec 8.4.4, as by email); then
 *      the admin sets a new admin password, and a super admin may also set a
 *      new master password.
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
import { and, eq, gt, gte, isNull, ne, sql } from 'drizzle-orm'
import type { Request } from 'express'
import type { AdminResetInfo } from '@raffwin/shared/admin-types'
import { resetCheckBody } from '@raffwin/shared/admin-schemas'
import { adminEmailResetCheckBody, adminResetCompleteBody, adminResetRequestBody, telegramResetCompleteBody } from '@raffwin/shared/admin-web'
import type { AppContext, RequestMeta } from '../context'
import { lockNotAvailable } from '../db/client'
import { adminLoginFlows, adminMasterSecret, adminPasswordResets, adminSessions, adminUsers, securityEvents, type AdminUserRow } from '../db/schema'
import { newLinkToken, newRefreshToken, sha256Hex } from '../lib/crypto'
import { HttpError } from '../lib/http-error'
import { recordSecurityEvent } from '../lib/security-events'
import { readInitDataUser, verifyTelegramData } from '../lib/telegram-auth'
import { requestMeta } from '../http/middleware'
import type { Tx } from '../services/ledger'
import { appendAudit } from './audit'
import { revokeAllDevices } from './devices'
import { adminEmailReady, emailAdmin, hashPassword, noticeAdmin, verifyPassword } from './session'
import { checkTotp, isEnrolled, spendRecoveryCode } from './totp'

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

const EXPIRED = 'This reset link has expired or was already used. Ask for a new one by email from "Forgot password?" on the admin site.'

type Checked = { admin: AdminUserRow; resetId: string; telegramId: number }

const LINK_BUSY = 'This reset link is already being used. Try again in a moment.'

/**
 * The link's row, locked for this transaction without waiting: 429 when
 * another request holds it. These routes need no sign-in, and a refusal
 * records its security event through another pooled connection (ctx.db), so
 * a queue on one link as long as the pool would stall the holder and every
 * other request with it (lib/locks.ts).
 */
async function lockedLink<T>(q: { for(strength: 'update', config: { noWait: true }): PromiseLike<T> }): Promise<T> {
  try {
    return await q.for('update', { noWait: true })
  } catch (error) {
    if (lockNotAvailable(error)) throw new HttpError('RATE_LIMITED', LINK_BUSY)
    throw error
  }
}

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
  const [reset] = lock ? await lockedLink(q) : await q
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
  needsTotp: isEnrolled(admin),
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

/**
 * Step 2b: the new password(s). Single use; everything signed in as this
 * admin is signed out. An admin with an authenticator must give a code from
 * it or a recovery code, as in the email form (spec 8.4.4): the bound
 * Telegram account alone does not replace a password the authenticator
 * protects. Five wrong codes burn the link.
 */
export async function completePasswordReset(ctx: AppContext, req: Request): Promise<{ passwordChanged: boolean; masterChanged: boolean }> {
  const body = telegramResetCompleteBody.parse(req.body)
  const meta = requestMeta(ctx, req)
  const now = new Date(ctx.now())
  const passwordHash = body.password ? await hashPassword(body.password) : null
  const masterHash = body.master ? await hashPassword(body.master) : null
  if (!(await masterHashOf(ctx))) throw new HttpError('NOT_READY', 'Admin sign-in is switched off on this server.')

  const result = await ctx.db.transaction(async (tx) => {
    const checked = await checkLink(ctx, tx, req, body.token, body.initData, true)
    const { resetId, telegramId } = checked
    const [locked] = await tx.select().from(adminUsers).where(eq(adminUsers.id, checked.admin.id)).for('update')
    const admin = locked ?? checked.admin
    if (masterHash && admin.role !== 'super_admin') throw new HttpError('FORBIDDEN', 'Only a super admin can set the master password.', { master: 'Super admins only' })
    if (body.password && body.master && body.password === body.master) {
      throw new HttpError('INVALID_INPUT', 'Use a different password for the master password and your own.', { master: 'Same as your password' })
    }
    if (body.password && (await verifyPassword(admin.passwordHash, body.password))) {
      throw new HttpError('INVALID_INPUT', 'That is your current password. If you remember it, sign in with it.', { password: 'Same as now' })
    }
    let secondStep: 'totp' | 'recovery' | null = null
    if (isEnrolled(admin)) {
      if (body.totp === undefined && body.recoveryCode === undefined) {
        throw new HttpError('TOTP_REQUIRED', 'Enter the code from your authenticator app, or one of your recovery codes.', { totp: 'Enter the 6-digit code' })
      }
      const right = body.recoveryCode !== undefined ? await spendRecoveryCode(tx, admin.id, body.recoveryCode, now) : await checkTotp(ctx, tx, admin, body.totp as string)
      if (!right) return { kind: 'wrong_code' as const, admin, resetId }
      secondStep = body.recoveryCode !== undefined ? 'recovery' : 'totp'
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
      after: { via: 'telegram', secondStep, passwordChanged: !!passwordHash, masterChanged: !!masterHash, devicesRevoked },
      ipHash: meta.ipHash,
    })
    return { kind: 'ok' as const, admin, devicesRevoked }
  })

  if (result.kind === 'wrong_code') return wrongResetCode(ctx, meta, result.admin.id, result.resetId, now, EXPIRED)

  await recordSecurityEvent(ctx.db, ctx.log, {
    severity: 'high',
    category: 'admin',
    kind: masterHash ? 'admin_master_password_reset' : 'admin_password_reset',
    ipHash: meta.ipHash,
    route: meta.route,
    requestId: meta.requestId,
    details: { adminId: result.admin.id, passwordChanged: !!passwordHash, masterChanged: !!masterHash, devicesRevoked: result.devicesRevoked },
  })
  await tellAdmins(ctx, result.admin, !!passwordHash, !!masterHash, now, 'telegram')
  return { passwordChanged: !!passwordHash, masterChanged: !!masterHash }
}

/**
 * The admin, every other super admin, and on a master change every other
 * admin hear about it at once: by verified email while email is set up, else
 * by the bot (noticeAdmin). Never throws; a notice nobody could receive is logged.
 */
async function tellAdmins(ctx: AppContext, admin: AdminUserRow, password: boolean, master: boolean, at: Date, via: 'telegram' | 'email'): Promise<void> {
  const env = ctx.config.NODE_ENV === 'production' ? 'LIVE' : 'TEST'
  const time = at.toLocaleString('en-NG', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' })
  const what = [password ? 'admin password' : null, master ? `${env} master password` : null].filter(Boolean).join(' and the ')
  const who = `${admin.name}${admin.username ? ` (${admin.username})` : ''}`
  const from = via === 'telegram' ? 'from this Telegram account' : 'through a link sent to your email'
  const through = via === 'telegram' ? 'through Telegram' : 'by email'
  const others = await ctx.db.select().from(adminUsers).where(and(eq(adminUsers.status, 'active'), ne(adminUsers.id, admin.id)))

  const messages: { to: AdminUserRow; subject: string; text: string }[] = [
    {
      to: admin,
      subject: `${env}: your ${what} ${master && password ? 'were' : 'was'} reset`,
      text: `${env}: your ${what} ${master && password ? 'were' : 'was'} reset at ${time} (Lagos) ${from}. Every admin session and trusted device of yours was signed out. If this was not you, tell another super admin now.`,
    },
  ]
  for (const o of others) {
    if (master) {
      messages.push({
        to: o,
        subject: `${env}: the master password was changed`,
        text: `${env}: the master password was changed by ${who} at ${time} (Lagos). Ask them for the new one before your next full sign-in.${o.role === 'super_admin' ? ' If this was not expected, mark the account at risk in the admin.' : ''}`,
      })
    } else if (o.role === 'super_admin') {
      messages.push({
        to: o,
        subject: `${env} security: ${who} reset their admin password`,
        text: `${env} security: ${who} reset their admin password ${through} at ${time} (Lagos). If this was not expected, mark the account at risk in the admin.`,
      })
    }
  }
  for (const m of messages) {
    const went = await noticeAdmin(ctx, m.to, { subject: m.subject, text: m.text, purpose: 'other', refType: 'admin', refId: admin.id })
    if (!went) ctx.log.warn({ adminId: admin.id, to: m.to.id }, 'could not tell an admin about a password reset: no email or bot reaches them')
  }
}

/* By email (spec 4.1, 8.4.4) ---------------------------------------------------------- */

/** Wrong authenticator codes on one link before the link is burned */
const RESET_TOTP_TRIES = 5

const EMAIL_EXPIRED = 'This reset link has expired or was already used. Ask for a new one from "Forgot password?".'

/** Where a reset link points: the admin host (ADMIN_APP_URL), else <PUBLIC_APP_URL>/admin; null when neither is set */
export function adminResetLink(ctx: Pick<AppContext, 'config'>, token: string): string | null {
  const base = ctx.config.ADMIN_APP_URL ?? (ctx.config.PUBLIC_APP_URL ? new URL('admin/', ctx.config.PUBLIC_APP_URL.replace(/\/*$/, '/')).toString() : null)
  if (!base) return null
  // The token rides in the fragment: browsers never send it, so no server or proxy log can hold it (spec 8.1.13)
  return `${new URL('reset', base.replace(/\/*$/, '/')).toString()}#t=${token}`
}

/**
 * POST /auth/reset/request, run after the 200 has gone out (the route does
 * not wait), so neither the answer nor its timing says whether the username
 * exists. Every refusal is a security event; nothing is thrown.
 */
export async function requestEmailReset(ctx: AppContext, rawBody: unknown, meta: RequestMeta): Promise<void> {
  const parsed = adminResetRequestBody.safeParse(rawBody)
  if (!parsed.success) return
  const handle = parsed.data.username.trim().toLowerCase()
  const now = ctx.now()
  const [admin] = await ctx.db.select().from(adminUsers).where(eq(adminUsers.username, handle))
  const refuse = async (kind: string): Promise<void> => {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: kind === 'not_admin' ? 'low' : 'medium',
      category: 'admin',
      kind: `admin_reset_email_refused_${kind}`,
      ipHash: meta.ipHash,
      route: meta.route,
      requestId: meta.requestId,
      // An unknown name may be a password typed in the wrong box: only the admin id is kept, never the name
      details: { adminId: admin?.id ?? null },
      actionTaken: 'blocked',
    })
  }
  if (!(await masterHashOf(ctx))) return refuse('signin_off')
  if (!admin || admin.status !== 'active') return refuse('not_admin')
  if (admin.riskFlaggedAt) return refuse('at_risk')
  if (!admin.email) return refuse('no_email')
  if (!(await adminEmailReady(ctx))) return refuse('email_off')
  const [recent] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(adminPasswordResets)
    .where(and(eq(adminPasswordResets.adminId, admin.id), gt(adminPasswordResets.createdAt, new Date(now - 3_600_000))))
  if ((recent?.n ?? 0) >= RESETS_PER_HOUR) return refuse('too_many')
  const token = newLinkToken()
  const link = adminResetLink(ctx, token)
  if (!link) return refuse('no_url')

  const [row] = await ctx.db.transaction(async (tx) => {
    const inserted = await tx
      .insert(adminPasswordResets)
      .values({ adminId: admin.id, telegramId: null, method: 'email', tokenHash: sha256Hex(token), ipHash: meta.ipHash, expiresAt: new Date(now + RESET_MINUTES * 60_000) })
      .returning({ id: adminPasswordResets.id })
    await appendAudit(tx, { adminId: admin.id, action: 'admin.password.reset_link', targetType: 'admin', targetId: admin.id, after: { via: 'email' }, ipHash: meta.ipHash })
    return inserted
  })
  try {
    await emailAdmin(ctx, {
      adminId: admin.id,
      to: admin.email,
      toName: admin.name,
      subject: 'Reset your Raffle Win admin password',
      text: `Someone asked to reset the admin password of ${admin.username ?? admin.name}. The link works once, for ${RESET_MINUTES} minutes.\n\nIf this was not you, ignore this email: nothing changes until the link is used.`,
      link: { url: link, label: 'Reset password' },
      purpose: 'admin_reset',
      refType: 'admin_password_reset',
      refId: row?.id,
    })
  } catch (error) {
    // emailAdmin has recorded the failed send in outbound_messages; the link simply never arrives
    ctx.log.warn({ err: error, adminId: admin.id }, 'admin password reset: the email could not be sent')
  }
}

type EmailChecked = { admin: AdminUserRow; resetId: string }

/** An email link: unused, unexpired, for an active admin who is not at risk. Anything else is refused the same way. */
async function checkEmailLink(ctx: AppContext, tx: Tx, meta: RequestMeta, token: string, lock: boolean): Promise<EmailChecked> {
  const now = ctx.now()
  const refuse = async (kind: string, details: Record<string, unknown> = {}): Promise<never> => {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: 'high',
      category: 'admin',
      kind: `admin_reset_${kind}`,
      ipHash: meta.ipHash,
      route: meta.route,
      requestId: meta.requestId,
      details: { via: 'email', ...details },
      actionTaken: 'blocked',
    })
    throw new HttpError('AUTH_INVALID', EMAIL_EXPIRED)
  }
  const q = tx.select().from(adminPasswordResets).where(and(eq(adminPasswordResets.tokenHash, sha256Hex(token)), eq(adminPasswordResets.method, 'email')))
  const [reset] = lock ? await lockedLink(q) : await q
  if (!reset) return refuse('unknown_link')
  if (reset.usedAt) return refuse('link_used', { resetId: reset.id })
  if (reset.expiresAt.getTime() <= now) return refuse('link_expired', { resetId: reset.id })
  const [admin] = await tx.select().from(adminUsers).where(eq(adminUsers.id, reset.adminId))
  if (!admin || admin.status !== 'active') return refuse('admin_unavailable', { resetId: reset.id, adminId: reset.adminId })
  if (admin.riskFlaggedAt) return refuse('at_risk', { resetId: reset.id, adminId: admin.id })
  return { admin, resetId: reset.id }
}

/** POST /auth/reset/check with a link that came by email: who it is for, and whether an authenticator code is needed */
export async function checkEmailReset(ctx: AppContext, req: Request): Promise<AdminResetInfo> {
  const body = adminEmailResetCheckBody.parse(req.body)
  const meta = requestMeta(ctx, req)
  const { admin } = await ctx.db.transaction((tx) => checkEmailLink(ctx, tx, meta, body.token, false))
  return infoOf(ctx, admin)
}

/** Wrong authenticator codes given with this reset link so far */
async function wrongResetCodes(ctx: AppContext, resetId: string, since: Date): Promise<number> {
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(securityEvents)
    .where(and(eq(securityEvents.kind, 'admin_reset_wrong_totp'), gte(securityEvents.occurredAt, since), sql`${securityEvents.details}->>'resetId' = ${resetId}`))
  return row?.n ?? 0
}

/**
 * A wrong authenticator or recovery code on a reset link (either form):
 * recorded, and the fifth burns the link, so guessing a 6-digit code needs a
 * new link each time. Always throws.
 */
async function wrongResetCode(ctx: AppContext, meta: RequestMeta, adminId: string, resetId: string, now: Date, expired: string): Promise<never> {
  await recordSecurityEvent(ctx.db, ctx.log, {
    severity: 'high',
    category: 'admin',
    kind: 'admin_reset_wrong_totp',
    ipHash: meta.ipHash,
    route: meta.route,
    requestId: meta.requestId,
    details: { adminId, resetId },
    actionTaken: 'blocked',
  })
  if ((await wrongResetCodes(ctx, resetId, new Date(now.getTime() - RESET_MINUTES * 60_000))) >= RESET_TOTP_TRIES) {
    await ctx.db.update(adminPasswordResets).set({ usedAt: now }).where(and(eq(adminPasswordResets.id, resetId), isNull(adminPasswordResets.usedAt)))
    throw new HttpError('AUTH_INVALID', `That code is not right, and that was the last try. ${expired}`)
  }
  throw new HttpError('TOTP_REQUIRED', 'That code is not right.', { totp: 'Not right' })
}

/** POST /auth/reset/complete: the new password(s), with an authenticator code when the admin has one */
export async function completeEmailReset(ctx: AppContext, req: Request): Promise<{ passwordChanged: boolean; masterChanged: boolean }> {
  const body = adminResetCompleteBody.parse(req.body)
  const meta = requestMeta(ctx, req)
  const now = new Date(ctx.now())
  if (!(await masterHashOf(ctx))) throw new HttpError('NOT_READY', 'Admin sign-in is switched off on this server.')
  const passwordHash = body.password ? await hashPassword(body.password) : null
  const masterHash = body.master ? await hashPassword(body.master) : null

  const result = await ctx.db.transaction(async (tx) => {
    const { admin, resetId } = await checkEmailLink(ctx, tx, meta, body.token, true)
    const [locked] = await tx.select().from(adminUsers).where(eq(adminUsers.id, admin.id)).for('update')
    const a = locked ?? admin
    const hasTotp = isEnrolled(a)
    if (masterHash && a.role !== 'super_admin') throw new HttpError('FORBIDDEN', 'Only a super admin can set the master password.', { master: 'Super admins only' })
    if (masterHash && !hasTotp) {
      throw new HttpError('FORBIDDEN', 'The master password can be reset by email only with a code from an authenticator app. Set one up in My account first.', { master: 'Needs an authenticator' })
    }
    if (body.password && body.master && body.password === body.master) {
      throw new HttpError('INVALID_INPUT', 'Use a different password for the master password and your own.', { master: 'Same as your password' })
    }
    if (body.password && (await verifyPassword(a.passwordHash, body.password))) {
      throw new HttpError('INVALID_INPUT', 'That is your current password. If you remember it, sign in with it.', { password: 'Same as now' })
    }
    let secondStep: 'totp' | 'recovery' | null = null
    if (hasTotp) {
      if (body.totp === undefined && body.recoveryCode === undefined) {
        throw new HttpError('TOTP_REQUIRED', 'Enter the code from your authenticator app, or one of your recovery codes.', { totp: 'Enter the 6-digit code' })
      }
      const right =
        body.recoveryCode !== undefined ? await spendRecoveryCode(tx, a.id, body.recoveryCode, now) : await checkTotp(ctx, tx, a, body.totp as string)
      if (!right) return { kind: 'wrong_code' as const, admin: a, resetId }
      secondStep = body.recoveryCode !== undefined ? 'recovery' : 'totp'
    }

    await tx.update(adminPasswordResets).set({ usedAt: now }).where(eq(adminPasswordResets.id, resetId))
    // Any other unused link for this admin dies with this one
    await tx
      .update(adminPasswordResets)
      .set({ usedAt: now })
      .where(and(eq(adminPasswordResets.adminId, a.id), ne(adminPasswordResets.id, resetId), isNull(adminPasswordResets.usedAt)))
    await tx
      .update(adminUsers)
      .set({
        ...(passwordHash ? { passwordHash } : {}),
        failedLogins: 0,
        lockedUntil: null,
        // The link was opened from the inbox: that proves the address
        ...(a.email && a.emailVerifiedAt === null ? { emailVerifiedAt: now } : {}),
        updatedAt: sql`now()`,
      })
      .where(eq(adminUsers.id, a.id))
    if (masterHash) {
      await tx
        .insert(adminMasterSecret)
        .values({ id: 'master', passwordHash: masterHash, changedByAdminId: a.id, changedAt: now })
        .onConflictDoUpdate({ target: adminMasterSecret.id, set: { passwordHash: masterHash, changedByAdminId: a.id, changedAt: now } })
      // As in the Telegram form: a bot sign-in lockout ends only with a new master password
      if (a.telegramId !== null) {
        await tx
          .update(adminLoginFlows)
          .set({ step: 'idle', username: null, failedCount: 0, lockedUntil: null, updatedAt: sql`now()` })
          .where(eq(adminLoginFlows.telegramId, a.telegramId))
      }
    }
    await tx.update(adminSessions).set({ revokedAt: now }).where(and(eq(adminSessions.adminId, a.id), isNull(adminSessions.revokedAt)))
    const devicesRevoked = await revokeAllDevices(tx, a.id, 'password_reset', now)
    await appendAudit(tx, {
      adminId: a.id,
      action: 'admin.password.self_reset',
      targetType: 'admin',
      targetId: a.id,
      after: { via: 'email', secondStep, passwordChanged: !!passwordHash, masterChanged: !!masterHash, devicesRevoked },
      ipHash: meta.ipHash,
    })
    return { kind: 'ok' as const, admin: a, devicesRevoked }
  })

  if (result.kind === 'wrong_code') return wrongResetCode(ctx, meta, result.admin.id, result.resetId, now, EMAIL_EXPIRED)

  await recordSecurityEvent(ctx.db, ctx.log, {
    severity: 'high',
    category: 'admin',
    kind: masterHash ? 'admin_master_password_reset' : 'admin_password_reset',
    ipHash: meta.ipHash,
    route: meta.route,
    requestId: meta.requestId,
    details: { via: 'email', adminId: result.admin.id, passwordChanged: !!passwordHash, masterChanged: !!masterHash, devicesRevoked: result.devicesRevoked },
  })
  await tellAdmins(ctx, result.admin, !!passwordHash, !!masterHash, now, 'email')
  return { passwordChanged: !!passwordHash, masterChanged: !!masterHash }
}
