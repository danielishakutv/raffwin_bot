/**
 * Admin sign-in (decisions of 16 Oct). There is no admin website: admins sign
 * in through the bot, and every session needs two factors:
 *
 *   possession: the Telegram account bound to that admin. It is bound on the
 *               admin's first successful login, and only when that account's
 *               username matches the telegram_username a super admin
 *               registered. From then on the admin username works only from
 *               that one Telegram account.
 *   knowledge:  a hidden bot command, then the master password, the admin
 *               username and the admin password (bot/admin-login.ts). The bot
 *               deletes each of those messages as soon as it reads them.
 *
 * A successful login hands out a one-time ticket (5 minutes) on an "Open
 * admin" button. The admin screen exchanges it, together with the Mini App's
 * signed initData for the same Telegram account, for a bearer token: 8 h
 * absolute, 30 min idle (2 h for super admins), revocable. Super admins may
 * keep it in Telegram's secure storage on their phone; reopening the Mini App
 * resumes it only with fresh initData from the bound account (resumeSession). Every login attempt
 * and every admin request is written to the hash-chained audit log.
 *
 * Since 17 Oct there is also a browser (desktop) sign-in with the same
 * secrets, where the possession factor is a 6-digit code the bot sends to the
 * bound Telegram account (admin/web-login.ts). Its sessions are the same
 * bearer tokens with channel 'browser', the same limits, and no resume.
 *
 * Since 19 Oct all of the above is for a device's first sign-in only: a
 * successful full sign-in can register the device as trusted, and a trusted
 * device signs in with far less (admin/devices.ts). An account two admins have
 * marked at risk (admin/risk.ts) loses its devices and the super admin's longer
 * idle limit until it is cleared.
 */
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2'
import { and, eq, gt, isNull, sql } from 'drizzle-orm'
import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { z } from 'zod'
import type { AdminMe } from '@raffwin/shared/admin-types'
import type { AdminSecondStep } from '@raffwin/shared/admin-web'
import type { OutboundPurpose } from '@raffwin/shared/messaging'
import type { AppContext } from '../context'
import { adminSessions, adminTickets, adminUsers, outboundMessages, type AdminUserRow } from '../db/schema'

type AdminSessionRow = typeof adminSessions.$inferSelect
import { ProviderError, toProviderError } from '../lib/channels'
import { newRefreshToken, sha256Hex } from '../lib/crypto'
import { escapeHtml } from '../lib/html'
import { HttpError } from '../lib/http-error'
import { maskForRecord } from '../lib/mask'
import { recordSecurityEvent } from '../lib/security-events'
import { readInitDataUser, verifyTelegramData } from '../lib/telegram-auth'
import { requestMeta } from '../http/middleware'
import { getZeptoMail } from '../services/integrations'
import type { Tx } from '../services/ledger'
import { appendAudit, appendAuditAlone } from './audit'
import { registerDevice } from './devices'
import { can, permissionList, roleName, rolePermissions, type Permission } from './permissions'
import { protectOf } from './totp'

export const TICKET_MINUTES = 5

/** Minutes without a request before a session ends: longer for super admins, unless marked at risk */
export function idleMinutesFor(ctx: AppContext, admin: Pick<AdminUserRow, 'role' | 'riskFlaggedAt'>): number {
  return admin.role === 'super_admin' && !admin.riskFlaggedAt ? ctx.config.ADMIN_SUPER_IDLE_MINUTES : ctx.config.ADMIN_IDLE_MINUTES
}

/** How a session signed in: the bot's Open admin button, or the browser sign-in (admin/web-login.ts) */
export type AdminChannel = AdminSessionRow['channel']

export interface AdminCaller {
  user: AdminUserRow
  sessionId: string
  channel: AdminChannel
  /** The trusted device this session came from, if any */
  deviceId: string | null
  /** What the admin's role holds, loaded with the session (rolePermissions); check with can() */
  permissions: ReadonlySet<Permission>
  /** The role's name as it reads now (admin_roles.name), for AdminMe */
  roleName: string
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- Express's own extension point
  namespace Express {
    interface Request {
      admin?: AdminCaller
    }
  }
}

export function adminOf(req: Request): AdminCaller {
  if (!req.admin) throw new Error('adminOf() used on a route without requireAdmin')
  return req.admin
}

export function hashPassword(password: string): Promise<string> {
  return argonHash(password)
}

export async function verifyPassword(hash: string | null, password: string): Promise<boolean> {
  if (!hash) return false
  try {
    return await argonVerify(hash, password)
  } catch (error) {
    // A malformed stored hash reads as a wrong password, but is never silent: it means a broken row
    console.error('admin password check failed: the stored hash could not be read', error instanceof Error ? error.message : String(error))
    return false
  }
}

/** Audits a login event in its own transaction; never lets audit trouble hide the real outcome. */
export async function auditLogin(
  ctx: AppContext,
  entry: { adminId: string | null; action: string; telegramId: number; details?: Record<string, unknown>; ipHash?: string | null },
): Promise<void> {
  try {
    // Standalone (appendAuditAlone): failed sign-ins need no session, so they must not each hold a connection on the audit lock
    await appendAuditAlone(ctx.db, {
      adminId: entry.adminId,
      action: entry.action,
      targetType: 'telegram',
      targetId: String(entry.telegramId),
      after: entry.details ?? null,
      ipHash: entry.ipHash ?? null,
    })
  } catch (error) {
    ctx.log.error({ err: error, entry }, 'could not write admin login to the audit log')
  }
}

/** Issues the one-time ticket the bot puts on its "Open admin" button. */
export async function issueTicket(ctx: AppContext, adminId: string, telegramId: number): Promise<string> {
  const ticket = newRefreshToken()
  await ctx.db.insert(adminTickets).values({
    adminId,
    telegramId,
    tokenHash: sha256Hex(ticket),
    expiresAt: new Date(ctx.now() + TICKET_MINUTES * 60_000),
  })
  return ticket
}

export const ticketBody = z.object({
  ticket: z.string().min(20).max(100),
  initData: z.string().min(1).max(8192),
  /** Trust this device from now on (admin/devices.ts) */
  rememberDevice: z.boolean().optional().default(false),
  /** Telegram's platform name (ios, android, tdesktop...), for the device list */
  platform: z.string().max(30).optional(),
})

export interface AdminLogin {
  admin: AdminUserRow
  token: string
  expiresAt: number
  /** Set when this sign-in registered the device: the device keeps it */
  deviceToken?: string | null
  /** An 'enrol' sign-in confirmed an authenticator: its ten recovery codes, shown this once */
  recoveryCodes?: string[]
}

/**
 * Ticket + initData -> admin session. The ticket must be unused and fresh, and
 * the initData must be signed by our bot for the same Telegram account the
 * ticket was issued to, so a ticket copied out of the chat is useless elsewhere.
 */
export async function exchangeTicket(ctx: AppContext, req: Request): Promise<AdminLogin> {
  const body = ticketBody.parse(req.body)
  const meta = requestMeta(ctx, req)
  const now = ctx.now()
  const verified = verifyTelegramData(body.initData, ctx.config.BOT_TOKEN, {
    maxAgeSeconds: ctx.config.INITDATA_MAX_AGE_SECONDS,
    now,
  })
  const tg = verified.ok ? readInitDataUser(verified.fields) : null

  const refuse = async (kind: string, details: Record<string, unknown> = {}): Promise<never> => {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: 'high',
      category: 'admin',
      kind,
      ipHash: meta.ipHash,
      route: meta.route,
      requestId: meta.requestId,
      details: { telegramId: tg?.id ?? null, ...details },
      actionTaken: 'blocked',
    })
    await auditLogin(ctx, { adminId: null, action: 'admin.login.ticket_refused', telegramId: tg?.id ?? 0, details: { kind }, ipHash: meta.ipHash })
    throw new HttpError('AUTH_INVALID', 'This admin link has expired or was already used. Send the admin command to the bot again.')
  }

  if (!tg) return refuse(verified.ok ? 'admin_ticket_no_user' : `admin_ticket_initdata_${verified.reason}`)

  const result = await ctx.db.transaction(async (tx) => {
    const [t] = await tx.select().from(adminTickets).where(eq(adminTickets.tokenHash, sha256Hex(body.ticket))).for('update')
    if (!t) return { kind: 'unknown' as const }
    if (t.usedAt) return { kind: 'reused' as const }
    if (t.expiresAt.getTime() <= now) return { kind: 'expired' as const }
    if (t.telegramId !== tg.id) return { kind: 'other_account' as const, ticketTelegramId: t.telegramId }
    const [admin] = await tx.select().from(adminUsers).where(eq(adminUsers.id, t.adminId))
    if (!admin || admin.status !== 'active' || admin.telegramId !== tg.id) return { kind: 'admin_unavailable' as const }
    await tx.update(adminTickets).set({ usedAt: new Date(now) }).where(eq(adminTickets.id, t.id))
    const device = body.rememberDevice
      ? await registerDevice(ctx, tx, { admin, channel: 'telegram', userAgent: meta.userAgent, ipHash: meta.ipHash, platform: body.platform })
      : null
    const { token, expiresAt } = await openSession(ctx, tx, {
      admin,
      channel: 'telegram',
      deviceId: device?.deviceId ?? null,
      ipHash: meta.ipHash,
      userAgent: req.get('user-agent') ?? null,
      auditAfter: { telegramId: tg.id, deviceTrusted: !!device },
    })
    return { kind: 'ok' as const, admin, token, expiresAt, deviceToken: device?.token ?? null }
  })

  if (result.kind !== 'ok') {
    return refuse(`admin_ticket_${result.kind}`, 'ticketTelegramId' in result ? { ticketTelegramId: result.ticketTelegramId } : {})
  }
  return { admin: result.admin, token: result.token, expiresAt: result.expiresAt, deviceToken: result.deviceToken }
}

/**
 * Creates a session row (bearer token: 8 h absolute, idle limit by role, the
 * same for both channels) and audits admin.session.start, inside the caller's
 * transaction so the session exists only if the sign-in that earned it commits.
 */
export async function openSession(
  ctx: AppContext,
  tx: Tx,
  input: {
    admin: AdminUserRow
    channel: AdminChannel
    deviceId?: string | null
    ipHash: string | null
    userAgent: string | null
    auditAfter: Record<string, unknown>
    /** How the sign-in's second step was done; null for a trusted device or a Telegram ticket */
    secondStep?: AdminSecondStep | 'recovery' | null
  },
): Promise<{ token: string; expiresAt: number }> {
  const token = newRefreshToken()
  const expiresAt = ctx.now() + ctx.config.ADMIN_SESSION_HOURS * 3_600_000
  // admin:reset-2fa allows one enrol (spec 8.4.3): any completed sign-in, by
  // whatever step, uses it up, so 'enrol' (no possession factor at all) is not
  // offered again weeks later when email happens to be down (ADM-3)
  if (input.admin.enrolAllowed) {
    await tx.update(adminUsers).set({ enrolAllowed: false, updatedAt: sql`now()` }).where(eq(adminUsers.id, input.admin.id))
  }
  await tx.insert(adminSessions).values({
    adminId: input.admin.id,
    tokenHash: sha256Hex(token),
    ipHash: input.ipHash,
    userAgent: input.userAgent?.slice(0, 400) ?? null,
    expiresAt: new Date(expiresAt),
    channel: input.channel,
    deviceId: input.deviceId ?? null,
    secondStep: input.secondStep ?? null,
  })
  await appendAudit(tx, {
    adminId: input.admin.id,
    action: 'admin.session.start',
    targetType: 'admin',
    targetId: input.admin.id,
    after: input.auditAfter,
    ipHash: input.ipHash,
  })
  return { token, expiresAt }
}

export const resumeBody = z.object({ initData: z.string().min(1).max(8192) })

/**
 * Reopening the Mini App with a stored session token: it carries on only when
 * fresh initData proves the same bound Telegram account is holding it. A token
 * presented from any other account is revoked on the spot.
 */
export async function resumeSession(ctx: AppContext, req: Request): Promise<{ expiresAt: number }> {
  const { user, sessionId, channel } = adminOf(req)
  const body = resumeBody.parse(req.body)
  const meta = requestMeta(ctx, req)
  // Resuming is the Mini App's way back in; a browser session simply carries on (or signs in again)
  if (channel !== 'telegram') {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: 'medium',
      category: 'admin',
      kind: 'admin_resume_browser_session',
      ipHash: meta.ipHash,
      route: meta.route,
      requestId: meta.requestId,
      details: { adminId: user.id },
      actionTaken: 'blocked',
    })
    throw new HttpError('INVALID_INPUT', 'Only a session opened from the bot can be resumed in Telegram. Sign in again in the browser.')
  }
  const verified = verifyTelegramData(body.initData, ctx.config.BOT_TOKEN, { maxAgeSeconds: ctx.config.INITDATA_MAX_AGE_SECONDS, now: ctx.now() })
  const tg = verified.ok ? readInitDataUser(verified.fields) : null
  if (!tg || tg.id !== user.telegramId) {
    await ctx.db.transaction(async (tx) => {
      await tx.update(adminSessions).set({ revokedAt: sql`now()` }).where(eq(adminSessions.id, sessionId))
      await appendAudit(tx, { adminId: user.id, action: 'admin.session.resume_refused', targetType: 'admin', targetId: user.id, after: { telegramId: tg?.id ?? null }, ipHash: meta.ipHash })
    })
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: 'high',
      category: 'admin',
      kind: verified.ok ? 'admin_resume_other_account' : `admin_resume_initdata_${verified.reason}`,
      ipHash: meta.ipHash,
      route: meta.route,
      requestId: meta.requestId,
      details: { adminId: user.id, telegramId: tg?.id ?? null },
      actionTaken: 'blocked',
    })
    throw new HttpError('AUTH_INVALID', 'This admin session cannot be resumed here. Sign in from the bot again.')
  }
  const [s] = await ctx.db.select({ expiresAt: adminSessions.expiresAt }).from(adminSessions).where(eq(adminSessions.id, sessionId))
  await auditLogin(ctx, { adminId: user.id, action: 'admin.session.resume', telegramId: tg.id, ipHash: meta.ipHash })
  return { expiresAt: s?.expiresAt.getTime() ?? ctx.now() }
}

export async function logout(ctx: AppContext, req: Request): Promise<void> {
  const { user, sessionId } = adminOf(req)
  await ctx.db.transaction(async (tx) => {
    await tx.update(adminSessions).set({ revokedAt: sql`now()` }).where(eq(adminSessions.id, sessionId))
    await appendAudit(tx, { adminId: user.id, action: 'admin.session.end', targetType: 'admin', targetId: user.id })
  })
}

/* Middleware ----------------------------------------------------------------- */

/** What an admin who must enrol an authenticator may still reach (spec 8.4.4) */
const ENROL_ONLY = /^\/admin\/v1\/(me(\/.*)?|auth\/logout)$/

export function requireAdmin(ctx: AppContext): RequestHandler {
  return async (req, _res, next) => {
    const header = req.get('authorization') ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!token) throw new HttpError('AUTH_INVALID', 'Sign in to the admin first.')
    const now = ctx.now()
    const [row] = await ctx.db
      .select({ session: adminSessions, admin: adminUsers })
      .from(adminSessions)
      .innerJoin(adminUsers, eq(adminUsers.id, adminSessions.adminId))
      .where(
        and(
          eq(adminSessions.tokenHash, sha256Hex(token)),
          isNull(adminSessions.revokedAt),
          gt(adminSessions.expiresAt, new Date(now)),
        ),
      )
    const idle = row ? now - row.session.lastSeenAt.getTime() > idleMinutesFor(ctx, row.admin) * 60_000 : false
    if (!row || row.admin.status !== 'active' || idle) {
      throw new HttpError('AUTH_INVALID', 'Your admin session has ended. Sign in again.')
    }
    if (now - row.session.lastSeenAt.getTime() > 60_000) {
      await ctx.db.update(adminSessions).set({ lastSeenAt: new Date(now) }).where(eq(adminSessions.id, row.session.id))
    }
    // Read through the 10 s roles cache, so a role change reaches every session within seconds
    const [permissions, name] = await Promise.all([rolePermissions(ctx, row.admin.role), roleName(ctx, row.admin.role)])
    req.admin = { user: row.admin, sessionId: row.session.id, channel: row.session.channel, deviceId: row.session.deviceId, permissions, roleName: name }
    // Three dismissals of the "protect this account" card: only the own-account routes until an authenticator is confirmed
    if (protectOf(ctx, row.admin).mustEnrol && !ENROL_ONLY.test(`${req.baseUrl}${req.path}`)) {
      throw new HttpError('TOTP_REQUIRED', 'Set up an authenticator app to carry on. It takes a minute, in My account.')
    }
    next()
  }
}

/**
 * The signed-in admin as the client sees it (AdminMe), with the role's name
 * as it reads now and the "protect this account" state. `permissions` is the
 * role's set: adminOf(req).permissions on an authed route, or what
 * rolePermissions returned right after a sign-in.
 */
export async function adminMe(
  ctx: AppContext,
  user: AdminUserRow,
  permissions: ReadonlySet<Permission>,
  channel: AdminChannel,
  trustedDevice: boolean,
): Promise<AdminMe> {
  return {
    id: user.id,
    name: user.name,
    telegramId: user.telegramId,
    role: user.role,
    roleName: await roleName(ctx, user.role),
    permissions: permissionList(permissions),
    channel,
    atRisk: user.riskFlaggedAt !== null,
    trustedDevice,
    email: user.email,
    emailVerified: user.email !== null && user.emailVerifiedAt !== null,
    totpEnrolled: user.totpConfirmedAt !== null && user.totpSecretEnc !== null,
    protect: protectOf(ctx, user),
  }
}

/** AdminMe for the caller of an authed route, re-read so a change made by this request shows */
export async function callerMe(ctx: AppContext, req: Request): Promise<AdminMe> {
  const { user, channel, deviceId, permissions } = adminOf(req)
  const [fresh] = await ctx.db.select().from(adminUsers).where(eq(adminUsers.id, user.id))
  return adminMe(ctx, fresh ?? user, permissions, channel, deviceId !== null)
}

/** The answer of every sign-in route */
export async function loginResponse(
  ctx: AppContext,
  login: AdminLogin,
  channel: AdminChannel,
  trustedDevice: boolean,
): Promise<{ token: string; expiresAt: number; idleMinutes: number; admin: AdminMe; deviceToken: string | null; recoveryCodes?: string[] }> {
  const permissions = await rolePermissions(ctx, login.admin.role)
  const [fresh] = await ctx.db.select().from(adminUsers).where(eq(adminUsers.id, login.admin.id))
  const admin = fresh ?? login.admin
  return {
    token: login.token,
    expiresAt: login.expiresAt,
    idleMinutes: idleMinutesFor(ctx, admin),
    admin: await adminMe(ctx, admin, permissions, channel, trustedDevice),
    deviceToken: login.deviceToken ?? null,
    ...(login.recoveryCodes ? { recoveryCodes: login.recoveryCodes } : {}),
  }
}

/* Messages to admins ---------------------------------------------------------------- */

/**
 * Email reaches admins only while ZeptoMail is switched on with a key and a
 * From address (services/integrations.ts) and this process has a sender.
 */
export async function adminEmailReady(ctx: AppContext): Promise<boolean> {
  return !!ctx.channels.email && (await getZeptoMail(ctx)) !== null
}

/** The old bot can still reach this admin: a bot token is configured and the admin's Telegram account is bound */
export function adminTelegramReady(ctx: AppContext, admin: Pick<AdminUserRow, 'telegramId'>): boolean {
  return !!ctx.sendTelegram && admin.telegramId !== null
}

interface OutboundRecord {
  channel: 'email' | 'telegram'
  purpose: OutboundPurpose
  destination: string
  toName?: string | null
  subject?: string | null
  body: string
  adminId: string | null
  refType?: string
  refId?: string
  ok: boolean
  providerMessageId?: string | null
  error?: ProviderError | null
}

/**
 * The record every send outside the player outbox leaves in
 * outbound_messages (spec 3.1): codes and one-time links masked. Written after
 * the send, in its own statement; a failure to write it is logged, never
 * thrown, because the message itself already went (or did not) either way.
 */
async function recordOutbound(ctx: AppContext, r: OutboundRecord): Promise<void> {
  try {
    await ctx.db.insert(outboundMessages).values({
      channel: r.channel,
      purpose: r.purpose,
      destination: r.destination,
      toName: r.toName ?? null,
      // The subject too: a code or link token there must not be stored either (carry-forward 10)
      subject: r.subject === null || r.subject === undefined ? null : maskForRecord(r.subject),
      body: maskForRecord(r.body),
      status: r.ok ? 'sent' : 'failed',
      attempts: 1,
      sentAt: r.ok ? new Date(ctx.now()) : null,
      providerMessageId: r.providerMessageId ?? null,
      errorKind: r.error?.kind ?? null,
      error: r.error?.message.slice(0, 300) ?? null,
      adminId: r.adminId,
      refType: r.refType ?? null,
      refId: r.refId ?? null,
    })
  } catch (error) {
    ctx.log.error({ err: error, purpose: r.purpose, channel: r.channel, adminId: r.adminId }, 'could not record an admin message in outbound_messages')
  }
}

/** Plain text as the one-column email every admin message uses */
function adminEmailHtml(text: string, link?: { url: string; label: string }): string {
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 14px;line-height:1.5">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('')
  const button = link
    ? `<p style="margin:20px 0"><a href="${escapeHtml(link.url)}" style="background:#140c33;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">${escapeHtml(link.label)}</a></p>`
    : ''
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f4f4f6;font-family:Arial,Helvetica,sans-serif;color:#140c33"><div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:12px;padding:24px"><p style="margin:0 0 18px;font-weight:bold;font-size:18px">Raffle Win admin</p>${paragraphs}${button}</div></body></html>`
}

/**
 * One email to an admin through ctx.channels.email, recorded in
 * outbound_messages. Rejects with a ProviderError (not_configured when email
 * is not set up), so a caller can fall back to another channel.
 */
export async function emailAdmin(
  ctx: AppContext,
  msg: { adminId: string | null; to: string; toName?: string | null; subject: string; text: string; purpose: OutboundPurpose; link?: { url: string; label: string }; refType?: string; refId?: string },
): Promise<void> {
  const sender = ctx.channels.email
  const text = msg.link ? `${msg.text}\n\n${msg.link.label}: ${msg.link.url}` : msg.text
  const base = { channel: 'email' as const, purpose: msg.purpose, destination: msg.to, toName: msg.toName, subject: msg.subject, body: text, adminId: msg.adminId, refType: msg.refType, refId: msg.refId }
  if (!sender || !(await getZeptoMail(ctx))) {
    const error = new ProviderError('not_configured', 'Email is not set up on this server.', { provider: 'zeptomail' })
    await recordOutbound(ctx, { ...base, ok: false, error })
    throw error
  }
  try {
    const sent = await sender.send({ to: msg.to, toName: msg.toName ?? undefined, subject: msg.subject, text, html: adminEmailHtml(msg.text, msg.link), purpose: msg.purpose })
    await recordOutbound(ctx, { ...base, ok: true, providerMessageId: sent.providerId })
  } catch (thrown) {
    const error = toProviderError(thrown, 'zeptomail')
    await recordOutbound(ctx, { ...base, ok: false, error })
    throw error
  }
}

/** One bot message to an admin's bound Telegram account, recorded in outbound_messages; rejects like emailAdmin */
export async function telegramAdmin(
  ctx: AppContext,
  msg: { adminId: string | null; telegramId: number; text: string; html?: boolean; purpose: OutboundPurpose; refType?: string; refId?: string },
): Promise<void> {
  const send = ctx.sendTelegram
  const base = { channel: 'telegram' as const, purpose: msg.purpose, destination: String(msg.telegramId), body: msg.text, adminId: msg.adminId, refType: msg.refType, refId: msg.refId }
  if (!send) {
    const error = new ProviderError('not_configured', 'The bot is not set up on this server.', { provider: 'telegram' })
    await recordOutbound(ctx, { ...base, ok: false, error })
    throw error
  }
  try {
    const sent = await send(msg.telegramId, msg.text, msg.html ? { html: true } : undefined)
    await recordOutbound(ctx, { ...base, ok: true, providerMessageId: sent ? String(sent.messageId) : null })
  } catch (thrown) {
    const error = thrown instanceof ProviderError ? thrown : new ProviderError('unreachable', 'The bot could not deliver the message.', { provider: 'telegram' })
    await recordOutbound(ctx, { ...base, ok: false, error })
    throw thrown
  }
}

/**
 * A notice to an admin by whatever reaches them: their verified email while
 * email is set up, else the bot while it runs and they are bound. Never
 * throws; returns how it went out, or null when nothing could reach them.
 */
export async function noticeAdmin(
  ctx: AppContext,
  admin: Pick<AdminUserRow, 'id' | 'name' | 'email' | 'emailVerifiedAt' | 'telegramId'>,
  msg: { subject: string; text: string; purpose: OutboundPurpose; refType?: string; refId?: string },
): Promise<'email' | 'telegram' | null> {
  if (admin.email && admin.emailVerifiedAt && (await adminEmailReady(ctx))) {
    try {
      await emailAdmin(ctx, { adminId: admin.id, to: admin.email, toName: admin.name, subject: msg.subject, text: msg.text, purpose: msg.purpose, refType: msg.refType, refId: msg.refId })
      return 'email'
    } catch (error) {
      ctx.log.warn({ err: error, adminId: admin.id, purpose: msg.purpose }, 'an admin notice could not go by email; trying the bot')
    }
  }
  if (adminTelegramReady(ctx, admin)) {
    try {
      await telegramAdmin(ctx, { adminId: admin.id, telegramId: admin.telegramId as number, text: msg.text, purpose: msg.purpose, refType: msg.refType, refId: msg.refId })
      return 'telegram'
    } catch (error) {
      ctx.log.warn({ err: error, adminId: admin.id, purpose: msg.purpose }, 'an admin notice could not go by the bot either')
    }
  }
  return null
}

/**
 * Full audit trail: every admin request, reads included, is appended to the
 * audit log once the response is sent (method, route, status, query keys).
 * Writes additionally log their own before/after record.
 */
export function auditEveryRequest(ctx: AppContext): RequestHandler {
  return (req, res, next) => {
    res.on('finish', () => {
      const admin = req.admin?.user
      const route = `${req.method} ${req.baseUrl}${req.route?.path ?? req.path}`
      // Standalone (appendAuditAlone): requests that never signed in are recorded too, and each must not
      // hold a pooled connection waiting on the audit lock
      void appendAuditAlone(ctx.db, {
        adminId: admin?.id ?? null,
        action: 'admin.request',
        targetType: 'route',
        targetId: route,
        after: { status: res.statusCode, params: req.params, queryKeys: Object.keys(req.query) },
        ipHash: requestMeta(ctx, req).ipHash,
      }).catch((error: unknown) => ctx.log.error({ err: error, route }, 'could not audit admin request'))
    })
    next()
  }
}

export function requirePermission(ctx: AppContext, permission: Permission): RequestHandler {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const { user, permissions } = adminOf(req)
    if (!can({ role: user.role, permissions }, permission)) {
      const meta = requestMeta(ctx, req)
      await recordSecurityEvent(ctx.db, ctx.log, {
        severity: 'medium',
        category: 'admin',
        kind: 'admin_forbidden',
        ipHash: meta.ipHash,
        route: meta.route,
        requestId: meta.requestId,
        details: { adminId: user.id, role: user.role, permission },
        actionTaken: 'blocked',
      })
      throw new HttpError('FORBIDDEN', `Your role (${user.role}) cannot do this.`)
    }
    next()
  }
}
