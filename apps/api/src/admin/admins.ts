/**
 * Admin accounts, managed from the admin screen by an admin holding
 * admins.manage (the first one comes from the CLI). A new admin gets a
 * generated password shown once to whoever created them, and an email on
 * record for their sign-in codes (spec 4.1, 8.4.1); a Telegram username is
 * optional and only binds the old bot sign-in while the bot runs.
 *
 * Role guards (spec 8.4.5), all checked here and never only in the client:
 *  - an account is created with, or given, only a role whose permissions the
 *    actor holds every one of (roles.ts assertCanAssign);
 *  - only a super admin creates, changes the role of, resets, disables or
 *    enables a super admin account, or makes anyone a super admin;
 *  - changing the role of, resetting the password of, disabling or enabling
 *    an admin needs every permission their role holds (assertHoldsAllOf);
 *  - nobody changes their own role, and the last active super admin is never
 *    disabled or demoted.
 *
 * The admin's own email (spec 8.4.2) is changed only by startOwnEmail and
 * verifyOwnEmail: a code to the new address, a notice to the old one.
 */
import { randomInt, randomUUID } from 'node:crypto'
import { and, asc, eq, gt, isNull, lt, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { maskEmail } from '@raffwin/shared'
import {
  SUPER_ADMIN_ROLE,
  adminCreateBody,
  type AdminAccountView,
  type AdminEmailChallenge,
} from '@raffwin/shared/admin-web'
import { isDevOrTest } from '../config'
import type { AppContext, RequestMeta } from '../context'
import { uniqueViolation } from '../db/client'
import { adminSessions, adminUsers, authChallenges, users, type AdminUserRow } from '../db/schema'
import { newOneTimeCode, oneTimeCodeHash, sameHex } from '../lib/crypto'
import { HttpError } from '../lib/http-error'
import { recordSecurityEvent } from '../lib/security-events'
import type { Tx } from '../services/ledger'
import { appendAudit } from './audit'
import { revokeAllDevices } from './devices'
import { isSuperRole, roleName, type PermissionCaller } from './permissions'
import { assertCanAssign, assertCanAssignLocked, lockedRolePermissions, lockRoles, otherActiveSuperAdmins, type RoleActor } from './roles'
import { adminEmailReady, emailAdmin, hashPassword, verifyPassword } from './session'
import { isEnrolled } from './totp'

/** POST /admin/v1/admins: an email is required, a Telegram username is not (spec 4.1) */
export const createBody = adminCreateBody

/**
 * Making a player an admin: the player's Telegram account is bound at once,
 * so an email is optional here; without one the admin signs in with the bot
 * code until they add one in My account.
 */
export const fromPlayerBody = adminCreateBody.pick({ name: true, username: true, role: true }).extend({ email: adminCreateBody.shape.email.optional() })

/** What every admin route that changes an account needs to know about the caller */
export type AdminActor = RoleActor

async function toView(ctx: Pick<AppContext, 'db' | 'now'>, a: AdminUserRow): Promise<AdminAccountView> {
  return {
    id: a.id,
    name: a.name,
    username: a.username,
    email: a.email,
    emailVerified: a.email !== null && a.emailVerifiedAt !== null,
    role: a.role,
    roleName: await roleName(ctx, a.role),
    status: a.status,
    totpEnrolled: isEnrolled(a),
    telegramUsername: a.telegramUsername,
    telegramBound: a.telegramId !== null,
    atRisk: a.riskFlaggedAt !== null,
    lastLoginAt: a.lastLoginAt?.toISOString() ?? null,
    createdAt: a.createdAt.toISOString(),
  }
}

/** 16 characters, no look-alikes: easy to read out, ~94 bits. */
export function generatePassword(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789'
  let out = ''
  for (let i = 0; i < 16; i += 1) out += alphabet[randomInt(alphabet.length)]
  return out
}

/** Super admin accounts are for super admins to manage; `what` completes "Only a super admin can ..." */
function assertCanTouch(actor: PermissionCaller, target: Pick<AdminUserRow, 'role'>, what: string): void {
  if (target.role === SUPER_ADMIN_ROLE && !isSuperRole(actor.role)) {
    throw new HttpError('FORBIDDEN', `Only a super admin can ${what} a super admin.`)
  }
}

export async function list(ctx: AppContext): Promise<AdminAccountView[]> {
  const rows = await ctx.db.select().from(adminUsers).orderBy(asc(adminUsers.createdAt))
  return Promise.all(rows.map((r) => toView(ctx, r)))
}

function createConflict(error: unknown, telegramUsername: string | null | undefined): never {
  const c = uniqueViolation(error)
  if (c === 'admin_users_username_key') throw new HttpError('INVALID_INPUT', 'That admin username is taken.', { username: 'Taken' })
  if (c === 'admin_users_email_key') throw new HttpError('CONTACT_IN_USE', 'Another admin already uses that email.', { email: 'Already an admin' })
  if (c === 'admin_users_telegram_id_key') throw new HttpError('INVALID_INPUT', 'This Telegram account is already an admin.')
  if (c === 'admin_users_telegram_username_key') {
    throw new HttpError('INVALID_INPUT', telegramUsername ? `Another admin is already waiting to be bound to @${telegramUsername}.` : 'That Telegram account is already an admin.', {
      telegramUsername: 'Already an admin',
    })
  }
  throw error
}

async function createdEvent(ctx: AppContext, route: string, details: Record<string, unknown>): Promise<void> {
  await recordSecurityEvent(ctx.db, ctx.log, { severity: 'high', category: 'admin', kind: 'admin_created', ipHash: null, route, details })
}

export async function create(ctx: AppContext, actor: AdminActor, body: z.infer<typeof createBody>): Promise<{ admin: AdminAccountView; password: string }> {
  await assertCanAssign(ctx, actor, body.role)
  const password = generatePassword()
  const passwordHash = await hashPassword(password)
  let row: AdminUserRow
  try {
    row = await ctx.db.transaction(async (tx) => {
      // Under the roles lock, on the role as stored now: it cannot be archived or widened between the check and the insert
      await lockRoles(tx)
      await assertCanAssignLocked(tx, actor, body.role)
      const [created] = await tx
        .insert(adminUsers)
        .values({ name: body.name, username: body.username, email: body.email, telegramUsername: body.telegramUsername ?? null, role: body.role, passwordHash })
        .returning()
      if (!created) throw new Error('admin insert returned no row')
      await appendAudit(tx, { adminId: actor.id, action: 'admin.create', targetType: 'admin', targetId: created.id, after: body })
      return created
    })
  } catch (error) {
    createConflict(error, body.telegramUsername)
  }
  await createdEvent(ctx, 'POST /admin/v1/admins', { byAdminId: actor.id, adminId: row.id, role: body.role })
  return { admin: await toView(ctx, row), password }
}

const TELEGRAM_USERNAME = /^[a-z0-9_]{5,32}$/

/**
 * Makes an existing player an admin. Their Telegram account is bound at once
 * by its id (taken from the player's signed sign-in, so it is trusted), not by
 * a username they could change. The sign-in still needs the master password and
 * the generated password, shown once to whoever made them an admin.
 */
export async function createFromPlayer(
  ctx: AppContext,
  actor: AdminActor,
  userId: string,
  body: z.infer<typeof fromPlayerBody>,
): Promise<{ admin: AdminAccountView; password: string }> {
  await assertCanAssign(ctx, actor, body.role)
  const [player] = await ctx.db.select({ id: users.id, telegramId: users.telegramId, tgUsername: users.tgUsername }).from(users).where(eq(users.id, userId))
  if (!player) throw new HttpError('NOT_FOUND', 'No such player.')
  // Without Telegram or an email nothing could carry this admin's sign-in code
  if (player.telegramId === null && !body.email) {
    throw new HttpError('INVALID_INPUT', 'This player has no Telegram account. Give their email so their sign-in codes can reach them.', { email: 'Needed' })
  }
  if (player.telegramId !== null) {
    const [existing] = await ctx.db.select({ name: adminUsers.name }).from(adminUsers).where(eq(adminUsers.telegramId, player.telegramId))
    if (existing) throw new HttpError('INVALID_INPUT', `This Telegram account is already the admin ${existing.name}.`)
  }
  const tgUsername = player.tgUsername?.toLowerCase() ?? null
  const telegramUsername = player.telegramId !== null && tgUsername && TELEGRAM_USERNAME.test(tgUsername) ? tgUsername : null
  const password = generatePassword()
  const passwordHash = await hashPassword(password)
  let row: AdminUserRow
  try {
    row = await ctx.db.transaction(async (tx) => {
      await lockRoles(tx)
      await assertCanAssignLocked(tx, actor, body.role)
      const [created] = await tx
        .insert(adminUsers)
        .values({ name: body.name, username: body.username, email: body.email ?? null, telegramId: player.telegramId, telegramUsername, role: body.role, passwordHash })
        .returning()
      if (!created) throw new Error('admin insert returned no row')
      await appendAudit(tx, {
        adminId: actor.id,
        action: 'admin.create',
        targetType: 'admin',
        targetId: created.id,
        after: { ...body, fromPlayer: player.id, telegramId: player.telegramId, telegramUsername },
      })
      return created
    })
  } catch (error) {
    createConflict(error, telegramUsername)
  }
  await createdEvent(ctx, 'POST /admin/v1/users/:id/make-admin', { byAdminId: actor.id, adminId: row.id, role: body.role, fromPlayer: player.id })
  return { admin: await toView(ctx, row), password }
}

/**
 * New password, shown once; every session of that admin ends and every
 * trusted device is revoked. Only for an admin whose role holds nothing the
 * actor lacks (carry-forward 8): whoever knows the new password could
 * otherwise sign in as someone who outranks them. It also uses up a pending
 * enrol from admin:reset-2fa, so the person who chose the password cannot be
 * the one who sets up the new authenticator; the shell reset can be run again.
 */
export async function resetPassword(ctx: AppContext, actor: AdminActor, id: string): Promise<{ admin: AdminAccountView; password: string }> {
  const password = generatePassword()
  const passwordHash = await hashPassword(password)
  const row = await ctx.db.transaction(async (tx) => {
    // The roles lock: the target's role is read as it stands, and cannot change before this commits
    await lockRoles(tx)
    const [target] = await tx.select().from(adminUsers).where(eq(adminUsers.id, id)).for('update')
    if (!target) throw new HttpError('NOT_FOUND', 'No such admin.')
    assertCanTouch(actor, target, 'reset the password of')
    await assertHoldsAllOf(tx, actor, target, 'reset the password of')
    const [updated] = await tx.update(adminUsers).set({ passwordHash, enrolAllowed: false, updatedAt: sql`now()` }).where(eq(adminUsers.id, id)).returning()
    if (!updated) throw new HttpError('NOT_FOUND', 'No such admin.')
    await tx.update(adminSessions).set({ revokedAt: sql`now()` }).where(eq(adminSessions.adminId, id))
    // A reset means the old password may be known: no device is trusted on it any more
    const devicesRevoked = await revokeAllDevices(tx, id, 'password_reset', new Date(ctx.now()))
    await appendAudit(tx, { adminId: actor.id, action: 'admin.password.reset', targetType: 'admin', targetId: id, after: { devicesRevoked } })
    return updated
  })
  return { admin: await toView(ctx, row), password }
}

export async function setStatus(ctx: AppContext, actor: AdminActor, id: string, status: 'active' | 'disabled'): Promise<AdminAccountView> {
  if (id === actor.id && status === 'disabled') throw new HttpError('INVALID_INPUT', 'You cannot disable yourself.')
  const row = await ctx.db.transaction(async (tx) => {
    // The roles lock serialises this with role changes, so two requests cannot each leave the other as the last super admin
    await lockRoles(tx)
    const [target] = await tx.select().from(adminUsers).where(eq(adminUsers.id, id)).for('update')
    if (!target) throw new HttpError('NOT_FOUND', 'No such admin.')
    assertCanTouch(actor, target, status === 'disabled' ? 'disable' : 'enable')
    await assertHoldsAllOf(tx, actor, target, status === 'disabled' ? 'disable' : 'enable')
    if (status === 'disabled' && target.role === SUPER_ADMIN_ROLE && target.status === 'active' && (await otherActiveSuperAdmins(tx, id)) === 0) {
      throw new HttpError('INVALID_INPUT', 'This is the last active super admin. Make another super admin first.')
    }
    const [updated] = await tx.update(adminUsers).set({ status, updatedAt: sql`now()` }).where(eq(adminUsers.id, id)).returning()
    if (!updated) throw new HttpError('NOT_FOUND', 'No such admin.')
    if (status === 'disabled') await tx.update(adminSessions).set({ revokedAt: sql`now()` }).where(eq(adminSessions.adminId, id))
    await appendAudit(tx, { adminId: actor.id, action: `admin.${status === 'disabled' ? 'disable' : 'enable'}`, targetType: 'admin', targetId: id, before: { status: target.status }, after: { status } })
    return updated
  })
  return toView(ctx, row)
}

/**
 * The actor holds every permission the target's current role holds, read
 * from the database inside the caller's transaction (under lockRoles), not
 * from the per-process cache. An archived or missing role holds nothing, so
 * acting on an admin with one is always allowed; super_admin is covered by
 * assertCanTouch. `what` completes "so you cannot ... them".
 */
async function assertHoldsAllOf(tx: Tx, actor: PermissionCaller, target: Pick<AdminUserRow, 'role' | 'name'>, what: string): Promise<void> {
  if (target.role === SUPER_ADMIN_ROLE) return
  const held = await lockedRolePermissions(tx, target.role)
  if ([...held].some((p) => !actor.permissions.has(p))) {
    throw new HttpError('FORBIDDEN', `${target.name} can do things you cannot, so you cannot ${what} them.`)
  }
}

/**
 * PUT /admins/:id/role. Beyond the rules in the header: the actor must hold
 * everything the admin's current role holds too, so nobody takes powers away
 * from an admin who outranks them.
 */
export async function changeRole(ctx: AppContext, actor: AdminActor, id: string, body: { role: string; reason: string }, meta: RequestMeta): Promise<AdminAccountView> {
  if (id === actor.id) throw new HttpError('FORBIDDEN', 'You cannot change your own role. Ask another admin.')
  const newName = await assertCanAssign(ctx, actor, body.role)
  let before: AdminUserRow | null = null
  const row = await ctx.db.transaction(async (tx) => {
    await lockRoles(tx)
    const [target] = await tx.select().from(adminUsers).where(eq(adminUsers.id, id)).for('update')
    if (!target) throw new HttpError('NOT_FOUND', 'No such admin.')
    assertCanTouch(actor, target, 'change the role of')
    if (target.role === body.role) throw new HttpError('INVALID_INPUT', `${target.name} already has that role.`, { role: 'Unchanged' })
    await assertHoldsAllOf(tx, actor, target, 'change the role of')
    if (target.role === SUPER_ADMIN_ROLE && target.status === 'active' && (await otherActiveSuperAdmins(tx, id)) === 0) {
      throw new HttpError('INVALID_INPUT', 'This is the last active super admin. Make another super admin first.')
    }
    await assertCanAssignLocked(tx, actor, body.role)
    const [updated] = await tx.update(adminUsers).set({ role: body.role, updatedAt: sql`now()` }).where(eq(adminUsers.id, id)).returning()
    if (!updated) throw new HttpError('NOT_FOUND', 'No such admin.')
    before = target
    await appendAudit(tx, {
      adminId: actor.id,
      action: 'admin.role.change',
      targetType: 'admin',
      targetId: id,
      before: { role: target.role },
      after: { role: body.role, roleName: newName, reason: body.reason },
      ipHash: meta.ipHash,
    })
    return updated
  })
  await recordSecurityEvent(ctx.db, ctx.log, {
    severity: 'high',
    category: 'admin',
    kind: 'admin_role_changed',
    ipHash: meta.ipHash,
    route: meta.route,
    requestId: meta.requestId,
    details: { action: 'assign', byAdminId: actor.id, adminId: id, before: (before as AdminUserRow | null)?.role ?? null, after: body.role, reason: body.reason },
  })
  return toView(ctx, row)
}

// Trimmed like every sign-in trims, so the password set here is the one that works there
export const passwordBody = z.object({
  current: z.string().trim().min(1).max(200),
  next: z.string().trim().min(12, 'Use at least 12 characters').max(200),
})

/** An admin changes their own password; every other session of theirs ends. */
export async function changeOwnPassword(
  ctx: AppContext,
  adminId: string,
  keepSessionId: string,
  body: z.infer<typeof passwordBody>,
): Promise<void> {
  const [admin] = await ctx.db.select().from(adminUsers).where(eq(adminUsers.id, adminId))
  if (!admin) throw new HttpError('NOT_FOUND', 'No such admin.')
  if (!(await verifyPassword(admin.passwordHash, body.current))) {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: 'medium',
      category: 'admin',
      kind: 'admin_password_change_wrong_current',
      ipHash: null,
      route: 'POST /admin/v1/me/password',
      details: { adminId },
    })
    throw new HttpError('INVALID_INPUT', 'Your current password is not right.', { current: 'Not right' })
  }
  if (body.next === body.current) throw new HttpError('INVALID_INPUT', 'Choose a password you have not used here.', { next: 'Same as before' })
  const passwordHash = await hashPassword(body.next)
  await ctx.db.transaction(async (tx) => {
    await tx.update(adminUsers).set({ passwordHash, updatedAt: sql`now()` }).where(eq(adminUsers.id, adminId))
    await tx
      .update(adminSessions)
      .set({ revokedAt: sql`now()` })
      .where(and(eq(adminSessions.adminId, adminId), ne(adminSessions.id, keepSessionId), sql`${adminSessions.revokedAt} is null`))
    await appendAudit(tx, { adminId, action: 'admin.password.changed', targetType: 'admin', targetId: adminId })
  })
}

/* The admin's own email (spec 8.4.2) ------------------------------------------------ */

/** How long an own-email code works */
export const EMAIL_CODE_MINUTES = 10
/** Codes an admin may ask for in an hour */
export const EMAIL_CODES_PER_HOUR = 5
/** Wrong tries before a code stops working (also the database CHECK) */
const EMAIL_CODE_TRIES = 5
const RESEND_SECONDS = 60

async function ownEmailEvent(ctx: AppContext, meta: RequestMeta, kind: string, severity: 'low' | 'medium' | 'high', details: Record<string, unknown>): Promise<void> {
  await recordSecurityEvent(ctx.db, ctx.log, { severity, category: 'admin', kind, ipHash: meta.ipHash, route: meta.route, requestId: meta.requestId, details })
}

/**
 * POST /me/email/start: the current password, then a 6-digit code to the
 * new address. In development and test, with email not set up, the code is in
 * the answer (devCode) so the flow can be tried without a provider.
 */
export async function startOwnEmail(ctx: AppContext, adminId: string, body: { email: string; password: string }, meta: RequestMeta): Promise<AdminEmailChallenge> {
  const [admin] = await ctx.db.select().from(adminUsers).where(eq(adminUsers.id, adminId))
  if (!admin) throw new HttpError('NOT_FOUND', 'No such admin.')
  if (!(await verifyPassword(admin.passwordHash, body.password))) {
    await ownEmailEvent(ctx, meta, 'admin_email_wrong_password', 'medium', { adminId })
    throw new HttpError('INVALID_INPUT', 'Your password is not right.', { password: 'Not right' })
  }
  if (admin.email === body.email && admin.emailVerifiedAt) throw new HttpError('INVALID_INPUT', 'That is already your email.', { email: 'Unchanged' })
  const [taken] = await ctx.db.select({ id: adminUsers.id }).from(adminUsers).where(and(eq(adminUsers.email, body.email), ne(adminUsers.id, adminId)))
  if (taken) throw new HttpError('CONTACT_IN_USE', 'Another admin already uses that email.', { email: 'In use' })
  const now = ctx.now()
  const [recent] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(authChallenges)
    .where(and(eq(authChallenges.adminId, adminId), eq(authChallenges.purpose, 'admin_email'), gt(authChallenges.createdAt, new Date(now - 3_600_000))))
  if ((recent?.n ?? 0) >= EMAIL_CODES_PER_HOUR) {
    throw new HttpError('RATE_LIMITED', 'You have asked for several codes in the last hour. Wait a while and try again.')
  }
  const ready = await adminEmailReady(ctx)
  // An allow-list: on staging (a public site) an unconfigured email is NOT_READY, never a devCode
  const devMode = !ready && isDevOrTest(ctx.config)
  if (!ready && !devMode) {
    throw new HttpError('NOT_READY', 'Email is not set up on this server yet. A super admin turns it on in Settings, Integrations.')
  }
  const id = randomUUID()
  const code = newOneTimeCode()
  const expiresAt = now + EMAIL_CODE_MINUTES * 60_000
  await ctx.db.insert(authChallenges).values({
    id,
    purpose: 'admin_email',
    channel: 'email',
    destination: body.email,
    adminId,
    codeHash: oneTimeCodeHash(id, code),
    ipHash: meta.ipHash,
    userAgent: meta.userAgent,
    lastSentAt: new Date(now),
    expiresAt: new Date(expiresAt),
  })
  if (ready) {
    try {
      await emailAdmin(ctx, {
        adminId,
        to: body.email,
        toName: admin.name,
        // Never the code in a subject: subjects show in notifications and lock screens
        subject: 'Your Raffle Win admin code',
        text: `Your code to confirm this email for your Raffle Win admin account is ${code}. It works for ${EMAIL_CODE_MINUTES} minutes.\n\nIf you did not ask for it, ignore this email and tell the other admins.`,
        purpose: 'admin_email',
        refType: 'auth_challenge',
        refId: id,
      })
    } catch (error) {
      // Nothing reached the address: end the challenge so the hourly count is the only trace
      await ctx.db.update(authChallenges).set({ expiresAt: new Date(now) }).where(eq(authChallenges.id, id))
      ctx.log.warn({ err: error, adminId }, 'the own-email code could not be sent')
      throw new HttpError('NOT_READY', 'The code could not be sent to that address. Check it and try again in a minute.', undefined, { status: 502 })
    }
  }
  await ownEmailEvent(ctx, meta, 'admin_email_code_sent', 'low', { adminId, to: maskEmail(body.email) })
  return {
    challengeId: id,
    sentTo: maskEmail(body.email),
    expiresAt,
    resendAt: now + RESEND_SECONDS * 1000,
    ...(devMode ? { devCode: code } : {}),
  }
}

/**
 * POST /me/email/verify: the try is counted before the code is compared, in
 * its own statement, so a wrong guess is never rolled back. The right code
 * saves the address as verified, ends the challenge, and tells the old address.
 */
export async function verifyOwnEmail(ctx: AppContext, adminId: string, body: { challengeId: string; code: string }, meta: RequestMeta): Promise<void> {
  const now = new Date(ctx.now())
  const [challenge] = await ctx.db
    .update(authChallenges)
    .set({ attempts: sql`${authChallenges.attempts} + 1` })
    .where(
      and(
        eq(authChallenges.id, body.challengeId),
        eq(authChallenges.adminId, adminId),
        eq(authChallenges.purpose, 'admin_email'),
        isNull(authChallenges.usedAt),
        gt(authChallenges.expiresAt, now),
        lt(authChallenges.attempts, EMAIL_CODE_TRIES),
      ),
    )
    .returning()
  if (!challenge?.codeHash) {
    throw new HttpError('CODE_INVALID', 'That code has expired or was tried too many times. Ask for a new one.', { code: 'Expired' })
  }
  if (!sameHex(challenge.codeHash, oneTimeCodeHash(challenge.id, body.code))) {
    if (challenge.attempts >= EMAIL_CODE_TRIES) await ownEmailEvent(ctx, meta, 'admin_email_code_locked', 'medium', { adminId, challengeId: challenge.id })
    throw new HttpError('CODE_INVALID', 'That code is not right.', { code: 'Not right' })
  }
  const newEmail = challenge.destination
  let old: { email: string | null; name: string } | null = null
  try {
    await ctx.db.transaction(async (tx) => {
      const used = await tx
        .update(authChallenges)
        .set({ usedAt: now })
        .where(and(eq(authChallenges.id, challenge.id), isNull(authChallenges.usedAt)))
        .returning({ id: authChallenges.id })
      if (used.length === 0) throw new HttpError('CODE_INVALID', 'That code was already used.', { code: 'Used' })
      const [admin] = await tx.select().from(adminUsers).where(eq(adminUsers.id, adminId)).for('update')
      if (!admin) throw new HttpError('NOT_FOUND', 'No such admin.')
      old = { email: admin.email, name: admin.name }
      await tx.update(adminUsers).set({ email: newEmail, emailVerifiedAt: now, updatedAt: sql`now()` }).where(eq(adminUsers.id, adminId))
      await appendAudit(tx, {
        adminId,
        action: 'admin.email.change',
        targetType: 'admin',
        targetId: adminId,
        before: { email: admin.email, verified: admin.emailVerifiedAt !== null },
        after: { email: newEmail, verified: true },
        ipHash: meta.ipHash,
      })
    })
  } catch (error) {
    if (uniqueViolation(error) === 'admin_users_email_key') throw new HttpError('CONTACT_IN_USE', 'Another admin already uses that email.', { email: 'In use' })
    throw error
  }
  const previous = old as { email: string | null; name: string } | null
  await ownEmailEvent(ctx, meta, 'admin_email_changed', 'high', { adminId, from: previous?.email ? maskEmail(previous.email) : null, to: maskEmail(newEmail) })
  if (previous?.email && previous.email !== newEmail && (await adminEmailReady(ctx))) {
    try {
      await emailAdmin(ctx, {
        adminId,
        to: previous.email,
        toName: previous.name,
        subject: 'Your Raffle Win admin email was changed',
        text: `The email on your Raffle Win admin account was changed to ${maskEmail(newEmail)}. Sign-in codes and notices now go there.\n\nIf this was not you, tell the other admins at once.`,
        purpose: 'admin_email',
        refType: 'admin',
        refId: adminId,
      })
    } catch (error) {
      // The change stands; the notice is a courtesy and its failure is recorded in outbound_messages
      ctx.log.warn({ err: error, adminId }, 'the old address could not be told about the email change')
    }
  }
}
