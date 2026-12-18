/**
 * The admin's authenticator app (spec 4.1, 8.4.3 and 8.4.4): RFC 6238 codes
 * from lib/admin-crypto.ts, the secret sealed with ADMIN_DATA_KEY, replay
 * protection through admin_users.totp_last_step, and ten single-use recovery
 * codes issued when an authenticator is confirmed.
 *
 *   POST /me/totp/start    current password -> a pending secret (not active yet)
 *   POST /me/totp/confirm  a code from it -> enrolled; the ten recovery codes, shown once
 *   POST /me/totp/disable  password + a code -> removed; the recovery codes die with it
 *   POST /me/totp/dismiss  closes the "protect this account" card once more
 *
 * After three dismissals without an authenticator, requireAdmin lets the
 * admin reach only /me/* and /auth/logout (TOTP_REQUIRED) until one is
 * confirmed. That gate is only applied while the server has ADMIN_DATA_KEY:
 * without it no secret can be stored, and forcing enrolment would lock every
 * admin out of everything.
 */
import { createHash, randomInt } from 'node:crypto'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { RECOVERY_CODE_COUNT, TOTP_PROMPT_MAX_DISMISSALS, type TotpConfirmed, type TotpStart } from '@raffwin/shared/admin-web'
import type { AppContext, RequestMeta } from '../context'
import { adminRecoveryCodes, adminSessions, adminUsers, type AdminUserRow } from '../db/schema'
import { decrypt, encrypt, newTotpSecret, otpauthUri, parseDataKey, verifyTotp } from '../lib/admin-crypto'
import { HttpError } from '../lib/http-error'
import { recordSecurityEvent } from '../lib/security-events'
import type { Tx } from '../services/ledger'
import { appendAudit } from './audit'
import { revokeAllDevices } from './devices'
import { verifyPassword } from './session'

/** A secret offered by /me/totp/start must be confirmed within this long */
export const TOTP_PENDING_MINUTES = 15

const NO_KEY = 'Add ADMIN_DATA_KEY to the server settings first.'

/** The server's data key, or null when ADMIN_DATA_KEY is not set (or is not a valid key) */
export function dataKey(ctx: Pick<AppContext, 'config' | 'log'>): Buffer | null {
  const raw = ctx.config.ADMIN_DATA_KEY
  if (!raw) return null
  try {
    return parseDataKey(raw)
  } catch (error) {
    // config.ts validates the shape at start-up; this only guards a test or a hand-built context
    ctx.log.error({ err: error }, 'ADMIN_DATA_KEY is not a 32-byte base64url key; authenticator secrets cannot be read')
    return null
  }
}

/** The data key, or 409 NOT_READY naming the missing setting */
export function requireDataKey(ctx: Pick<AppContext, 'config' | 'log'>): Buffer {
  const key = dataKey(ctx)
  if (!key) throw new HttpError('NOT_READY', `Authenticator apps cannot be used on this server yet. ${NO_KEY}`)
  return key
}

export function sealSecret(ctx: Pick<AppContext, 'config' | 'log'>, secret: string): string {
  return encrypt(secret, requireDataKey(ctx))
}

/** The plain base32 secret; NOT_READY when the key is missing or the sealed value cannot be opened with it */
export function openSecret(ctx: Pick<AppContext, 'config' | 'log'>, sealed: string): string {
  const key = requireDataKey(ctx)
  try {
    return decrypt(sealed, key)
  } catch (error) {
    ctx.log.error({ err: error }, 'an authenticator secret could not be decrypted with ADMIN_DATA_KEY (was the key changed?)')
    throw new HttpError('NOT_READY', 'The authenticator secret on this account cannot be read with the server key. Use a recovery code, or ask for admin:reset-2fa from the server.')
  }
}

/** What an authenticator app shows as the account: "Raffle Win Admin:<username>" */
export function totpAccount(admin: Pick<AdminUserRow, 'username' | 'name'>): string {
  return admin.username ?? admin.name
}

export function isEnrolled(admin: Pick<AdminUserRow, 'totpConfirmedAt' | 'totpSecretEnc'>): boolean {
  return admin.totpConfirmedAt !== null && admin.totpSecretEnc !== null
}

/** AdminMe.protect: the card after a sign-in without an authenticator; required after three dismissals */
export function protectOf(ctx: Pick<AppContext, 'config' | 'log'>, admin: AdminUserRow): { show: boolean; dismissals: number; mustEnrol: boolean } {
  const usable = dataKey(ctx) !== null
  const missing = usable && !isEnrolled(admin)
  return {
    show: missing,
    dismissals: admin.totpPromptDismissals,
    mustEnrol: missing && admin.totpPromptDismissals >= TOTP_PROMPT_MAX_DISMISSALS,
  }
}

/**
 * A code from the admin's confirmed authenticator. A match moves
 * totp_last_step forward in the same statement, guarded so a step at or
 * before the stored one never matches twice (two requests with one code: the
 * second finds the step already used). The caller holds the admin row lock
 * when it can; the guard makes the update safe either way.
 */
export async function checkTotp(ctx: Pick<AppContext, 'config' | 'log' | 'now'>, tx: Tx, admin: AdminUserRow, code: string): Promise<boolean> {
  if (!admin.totpSecretEnc || !admin.totpConfirmedAt) return false
  const secret = openSecret(ctx, admin.totpSecretEnc)
  const step = verifyTotp(secret, code, ctx.now(), admin.totpLastStep)
  if (step === null) return false
  const moved = await tx
    .update(adminUsers)
    .set({ totpLastStep: step, updatedAt: sql`now()` })
    .where(and(eq(adminUsers.id, admin.id), sql`(${adminUsers.totpLastStep} is null or ${adminUsers.totpLastStep} < ${step})`))
    .returning({ id: adminUsers.id })
  return moved.length === 1
}

/* Recovery codes ---------------------------------------------------------------- */

// No 0/O or 1/I: the codes are read off paper
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function recoveryHash(adminId: string, normalised: string): string {
  return createHash('sha256').update(`admin-recovery:${adminId}:${normalised}`).digest('hex')
}

/** XXXXX-XXXXX */
function newRecoveryCode(): string {
  let out = ''
  for (let i = 0; i < 10; i += 1) out += RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)]
  return `${out.slice(0, 5)}-${out.slice(5)}`
}

/** Voids every earlier code of this admin and stores ten new ones (hashes only); returns them for showing once */
export async function issueRecoveryCodes(tx: Tx, adminId: string, at: Date): Promise<string[]> {
  await tx
    .update(adminRecoveryCodes)
    .set({ voidedAt: at })
    .where(and(eq(adminRecoveryCodes.adminId, adminId), isNull(adminRecoveryCodes.usedAt), isNull(adminRecoveryCodes.voidedAt)))
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode)
  await tx.insert(adminRecoveryCodes).values(codes.map((c) => ({ adminId, codeHash: recoveryHash(adminId, c.replace('-', '')) })))
  return codes
}

/** Voids every live recovery code of this admin (authenticator removed or reset from the shell) */
export async function voidRecoveryCodes(tx: Tx, adminId: string, at: Date): Promise<number> {
  const rows = await tx
    .update(adminRecoveryCodes)
    .set({ voidedAt: at })
    .where(and(eq(adminRecoveryCodes.adminId, adminId), isNull(adminRecoveryCodes.usedAt), isNull(adminRecoveryCodes.voidedAt)))
    .returning({ id: adminRecoveryCodes.id })
  return rows.length
}

/**
 * Spends one recovery code (already normalised: 10 upper-case letters and
 * digits, as the shared body leaves it). One statement, so a code works once
 * even when two requests race. True when a live code matched.
 */
export async function spendRecoveryCode(tx: Tx, adminId: string, normalised: string, at: Date): Promise<boolean> {
  const rows = await tx
    .update(adminRecoveryCodes)
    .set({ usedAt: at })
    .where(
      and(
        eq(adminRecoveryCodes.adminId, adminId),
        eq(adminRecoveryCodes.codeHash, recoveryHash(adminId, normalised)),
        isNull(adminRecoveryCodes.usedAt),
        isNull(adminRecoveryCodes.voidedAt),
      ),
    )
    .returning({ id: adminRecoveryCodes.id })
  return rows.length === 1
}

/** Live recovery codes left, for the My account card */
export async function recoveryCodesLeft(ctx: Pick<AppContext, 'db'>, adminId: string): Promise<number> {
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(adminRecoveryCodes)
    .where(and(eq(adminRecoveryCodes.adminId, adminId), isNull(adminRecoveryCodes.usedAt), isNull(adminRecoveryCodes.voidedAt)))
  return row?.n ?? 0
}

/**
 * Makes `sealedSecret` the admin's confirmed authenticator (enrolment from
 * My account, or the 'enrol' sign-in step): replaces any earlier one, clears
 * the pending secret and the one-time enrol permission, records the step the
 * confirming code used, and issues ten new recovery codes.
 */
export async function confirmAuthenticator(tx: Tx, adminId: string, sealedSecret: string, step: number, at: Date): Promise<string[]> {
  await tx
    .update(adminUsers)
    .set({
      totpSecretEnc: sealedSecret,
      totpConfirmedAt: at,
      totpLastStep: step,
      totpPendingSecretEnc: null,
      totpPendingAt: null,
      enrolAllowed: false,
      updatedAt: sql`now()`,
    })
    .where(eq(adminUsers.id, adminId))
  return issueRecoveryCodes(tx, adminId, at)
}

/* Routes under /me/totp ---------------------------------------------------------- */

async function wrongPassword(ctx: AppContext, meta: RequestMeta, adminId: string, kind: string): Promise<never> {
  await recordSecurityEvent(ctx.db, ctx.log, {
    severity: 'medium',
    category: 'admin',
    kind,
    ipHash: meta.ipHash,
    route: meta.route,
    requestId: meta.requestId,
    details: { adminId },
    actionTaken: 'blocked',
  })
  throw new HttpError('INVALID_INPUT', 'Your password is not right.', { password: 'Not right' })
}

async function adminRow(ctx: AppContext, adminId: string): Promise<AdminUserRow> {
  const [admin] = await ctx.db.select().from(adminUsers).where(eq(adminUsers.id, adminId))
  if (!admin) throw new HttpError('NOT_FOUND', 'No such admin.')
  return admin
}

/** POST /me/totp/start: the current password, then a new secret to scan. Nothing changes until it is confirmed. */
export async function startTotp(ctx: AppContext, adminId: string, password: string, meta: RequestMeta): Promise<TotpStart> {
  requireDataKey(ctx)
  const admin = await adminRow(ctx, adminId)
  if (!(await verifyPassword(admin.passwordHash, password))) return wrongPassword(ctx, meta, adminId, 'admin_totp_start_wrong_password')
  if (isEnrolled(admin)) {
    throw new HttpError('INVALID_INPUT', 'An authenticator is already set up on this account. Turn it off first to move to another one.')
  }
  const secret = newTotpSecret()
  await ctx.db.transaction(async (tx) => {
    await tx
      .update(adminUsers)
      .set({ totpPendingSecretEnc: sealSecret(ctx, secret), totpPendingAt: new Date(ctx.now()), updatedAt: sql`now()` })
      .where(eq(adminUsers.id, adminId))
    // The secret itself never reaches the audit log
    await appendAudit(tx, { adminId, action: 'admin.totp.start', targetType: 'admin', targetId: adminId, ipHash: meta.ipHash })
  })
  return { secret, otpauthUri: otpauthUri(secret, totpAccount(admin)) }
}

/** POST /me/totp/confirm: a right code from the pending secret enrols it and returns the recovery codes once */
export async function confirmTotp(ctx: AppContext, adminId: string, code: string, meta: RequestMeta): Promise<Omit<TotpConfirmed, 'me'>> {
  requireDataKey(ctx)
  const now = ctx.now()
  const codes = await ctx.db.transaction(async (tx) => {
    const [admin] = await tx.select().from(adminUsers).where(eq(adminUsers.id, adminId)).for('update')
    if (!admin) throw new HttpError('NOT_FOUND', 'No such admin.')
    if (isEnrolled(admin)) throw new HttpError('INVALID_INPUT', 'An authenticator is already set up on this account.')
    const pendingAt = admin.totpPendingAt?.getTime() ?? 0
    if (!admin.totpPendingSecretEnc || now - pendingAt > TOTP_PENDING_MINUTES * 60_000) {
      throw new HttpError('INVALID_INPUT', 'Start again: press "Set up an authenticator" for a new code to scan.')
    }
    const step = verifyTotp(openSecret(ctx, admin.totpPendingSecretEnc), code, now, null)
    if (step === null) return null
    const recovery = await confirmAuthenticator(tx, adminId, admin.totpPendingSecretEnc, step, new Date(now))
    await appendAudit(tx, { adminId, action: 'admin.totp.enrol', targetType: 'admin', targetId: adminId, after: { via: 'my_account', recoveryCodes: recovery.length }, ipHash: meta.ipHash })
    return recovery
  })
  if (!codes) {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: 'medium',
      category: 'admin',
      kind: 'admin_totp_confirm_wrong_code',
      ipHash: meta.ipHash,
      route: meta.route,
      requestId: meta.requestId,
      details: { adminId },
      actionTaken: 'blocked',
    })
    throw new HttpError('INVALID_INPUT', 'That code is not right. Check the time on your phone and try the newest code.', { code: 'Not right' })
  }
  await recordSecurityEvent(ctx.db, ctx.log, {
    severity: 'medium',
    category: 'admin',
    kind: 'admin_totp_enrolled',
    ipHash: meta.ipHash,
    route: meta.route,
    requestId: meta.requestId,
    details: { adminId },
  })
  return { recoveryCodes: codes }
}

/**
 * POST /me/totp/disable: the password and a current code. The secret and the
 * recovery codes go; every other session of the admin ends, so a session
 * stolen before the change cannot keep going without the second factor.
 */
export async function disableTotp(ctx: AppContext, adminId: string, keepSessionId: string, body: { password: string; code: string }, meta: RequestMeta): Promise<void> {
  const admin = await adminRow(ctx, adminId)
  if (!isEnrolled(admin)) throw new HttpError('INVALID_INPUT', 'There is no authenticator on this account.')
  if (!(await verifyPassword(admin.passwordHash, body.password))) return wrongPassword(ctx, meta, adminId, 'admin_totp_disable_wrong_password')
  const now = new Date(ctx.now())
  const ok = await ctx.db.transaction(async (tx) => {
    const [locked] = await tx.select().from(adminUsers).where(eq(adminUsers.id, adminId)).for('update')
    if (!locked || !(await checkTotp(ctx, tx, locked, body.code))) return false
    await tx
      .update(adminUsers)
      .set({ totpSecretEnc: null, totpConfirmedAt: null, totpLastStep: null, totpPendingSecretEnc: null, totpPendingAt: null, updatedAt: sql`now()` })
      .where(eq(adminUsers.id, adminId))
    const voided = await voidRecoveryCodes(tx, adminId, now)
    await tx
      .update(adminSessions)
      .set({ revokedAt: now })
      .where(and(eq(adminSessions.adminId, adminId), sql`${adminSessions.id} <> ${keepSessionId}`, isNull(adminSessions.revokedAt)))
    await appendAudit(tx, { adminId, action: 'admin.totp.disable', targetType: 'admin', targetId: adminId, after: { recoveryCodesVoided: voided }, ipHash: meta.ipHash })
    return true
  })
  if (!ok) {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: 'medium',
      category: 'admin',
      kind: 'admin_totp_disable_wrong_code',
      ipHash: meta.ipHash,
      route: meta.route,
      requestId: meta.requestId,
      details: { adminId },
      actionTaken: 'blocked',
    })
    throw new HttpError('INVALID_INPUT', 'That code is not right.', { code: 'Not right' })
  }
  await recordSecurityEvent(ctx.db, ctx.log, {
    severity: 'high',
    category: 'admin',
    kind: 'admin_totp_disabled',
    ipHash: meta.ipHash,
    route: meta.route,
    requestId: meta.requestId,
    details: { adminId },
  })
}

/** POST /me/totp/dismiss: the card was closed once more (counted on the server, spec 8.4.4) */
export async function dismissPrompt(ctx: AppContext, adminId: string, meta: RequestMeta): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    const [admin] = await tx.select().from(adminUsers).where(eq(adminUsers.id, adminId)).for('update')
    if (!admin) throw new HttpError('NOT_FOUND', 'No such admin.')
    if (isEnrolled(admin)) return
    if (admin.totpPromptDismissals >= TOTP_PROMPT_MAX_DISMISSALS) {
      throw new HttpError('TOTP_REQUIRED', 'Set up an authenticator app to carry on. It takes a minute.')
    }
    const dismissals = admin.totpPromptDismissals + 1
    await tx.update(adminUsers).set({ totpPromptDismissals: dismissals, updatedAt: sql`now()` }).where(eq(adminUsers.id, adminId))
    await appendAudit(tx, { adminId, action: 'admin.totp.prompt_dismissed', targetType: 'admin', targetId: adminId, after: { dismissals }, ipHash: meta.ipHash })
  })
}

/**
 * admin:reset-2fa from the server shell: the authenticator and recovery codes
 * go, every session and trusted device ends, and the admin may finish one
 * sign-in by enrolling a new authenticator (enrol_allowed).
 */
export async function resetSecondFactor(ctx: Pick<AppContext, 'db' | 'now'>, adminId: string, reason: string): Promise<{ sessionsEnded: number; devicesRevoked: number; recoveryCodesVoided: number }> {
  const now = new Date(ctx.now())
  return ctx.db.transaction(async (tx) => {
    const [admin] = await tx.select().from(adminUsers).where(eq(adminUsers.id, adminId)).for('update')
    if (!admin) throw new HttpError('NOT_FOUND', 'No such admin.')
    await tx
      .update(adminUsers)
      .set({
        totpSecretEnc: null,
        totpConfirmedAt: null,
        totpLastStep: null,
        totpPendingSecretEnc: null,
        totpPendingAt: null,
        enrolAllowed: true,
        updatedAt: sql`now()`,
      })
      .where(eq(adminUsers.id, adminId))
    const recoveryCodesVoided = await voidRecoveryCodes(tx, adminId, now)
    const ended = await tx
      .update(adminSessions)
      .set({ revokedAt: now })
      .where(and(eq(adminSessions.adminId, adminId), isNull(adminSessions.revokedAt)))
      .returning({ id: adminSessions.id })
    const devicesRevoked = await revokeAllDevices(tx, adminId, 'second_factor_reset', now)
    const result = { sessionsEnded: ended.length, devicesRevoked, recoveryCodesVoided }
    await appendAudit(tx, { adminId: null, action: 'admin.totp.reset_from_shell', targetType: 'admin', targetId: adminId, after: { ...result, reason } })
    return result
  })
}
