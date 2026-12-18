/**
 * A signed-in player's own sign-in details (spec 1.4 and 8.1.9):
 *
 *   contact/start    add or change the phone or the email; needs the current
 *                    password (wrong ones count toward the sign-in lock) and
 *                    is limited to 5 a day
 *   contact/verify   saves the contact the code proved. If it is on another
 *                    account the answer is 409 CONTACT_IN_USE, said only now,
 *                    after the code proved control, and nothing changes. A
 *                    notice goes to the old contact of the same kind.
 *   password         change: other sessions end, this one stays
 */
import { eq, sql } from 'drizzle-orm'
import { AUTH_MESSAGES, maskIdentifier, type Profile } from '@raffwin/shared'
import type { ContactStartBody, ContactVerifyBody, PasswordChangeBody } from '@raffwin/shared/web-auth'
import type { AppContext, RequestMeta } from '../../context'
import { uniqueViolation } from '../../db/client'
import { users, type UserRow } from '../../db/schema'
import { HttpError } from '../../lib/http-error'
import { requireIdentifier } from '../../lib/identifier'
import { hashPlayerPassword, verifyPlayerPassword } from '../../lib/password-hash'
import { getProfile } from '../account'
import { flagSelfReferral } from '../phone'
import { findAccount, greetingName, lockUser, refusePasswordLikeContact, refuseReservedEmail, revokeSessions, setPassword, voidCodesToOldContact } from './accounts'
import { checkCode, codeInvalid, markUsed, startChallenge, type StartedChallenge } from './challenges'
import { isProduction, providerReady, sendNow } from './delivery'
import { contactDayRefusal } from './limits'
import { accountKeys, lockedUntil, lockKey, minutesLeft, recordFailure, recordLocked } from './login-lock'
import { contactColumns } from './signup'

const PASSWORD_CHECK_BUSY = 'Another check of your password is still running. Try again in a moment.'

function noPasswordYet(): HttpError {
  return new HttpError('NOT_READY', 'Choose a password for your account first.')
}

/**
 * Checks the account's own password on a signed-in form. Wrong answers count
 * toward the sign-in lock of every identifier on the account (spec 8.1.9);
 * while locked, nothing is checked and the answer is 429.
 */
async function checkOwnPassword(ctx: AppContext, user: UserRow, password: string, field: string, meta: RequestMeta): Promise<void> {
  const keys = accountKeys(user)
  const outcome = await ctx.db.transaction(async (tx) => {
    for (const key of [...keys].sort()) await lockKey(tx, key, PASSWORD_CHECK_BUSY)
    const nowMs = ctx.now()
    let until = 0
    for (const key of keys) until = Math.max(until, (await lockedUntil(tx, key, meta.ipHash, nowMs)) ?? 0)
    if (until > nowMs) {
      await verifyPlayerPassword(null, password)
      for (const key of keys) await recordLocked(ctx, tx, key, meta, nowMs, until)
      return { kind: 'locked' as const, until }
    }
    if (await verifyPlayerPassword(user.passwordHash, password)) return { kind: 'ok' as const }
    for (const key of keys) await recordFailure(ctx, tx, key, meta, nowMs, user.id)
    return { kind: 'wrong' as const }
  })
  if (outcome.kind === 'locked') {
    const n = minutesLeft(outcome.until, ctx.now())
    throw new HttpError('RATE_LIMITED', `Too many wrong passwords. Try again in ${n} minute${n === 1 ? '' : 's'}, or reset your password.`)
  }
  if (outcome.kind === 'wrong') throw new HttpError('INVALID_INPUT', 'That password is not right.', { [field]: 'That password is not right' })
}

export async function contactStart(ctx: AppContext, user: UserRow, body: ContactStartBody, meta: RequestMeta): Promise<StartedChallenge> {
  if (user.passwordHash === null) throw noPasswordYet()
  const id = requireIdentifier(body.identifier)
  refuseReservedEmail(ctx, id)
  if ((id.kind === 'phone' && user.phone === id.value) || (id.kind === 'email' && user.email === id.value)) {
    const message = 'That is already on your account.'
    throw new HttpError('INVALID_INPUT', message, { identifier: message })
  }
  await checkOwnPassword(ctx, user, body.password, 'password', meta)
  const known = (await findAccount(ctx.db, id)) !== null
  return startChallenge(
    ctx,
    { purpose: 'contact', identifier: id, userId: user.id, verifiable: true, payload: null, destinationKnown: known, toName: greetingName(user) },
    meta,
    (tx, nowMs) => contactDayRefusal(tx, user.id, nowMs),
  )
}

export interface ContactSaved {
  profile: Profile
  /** The notice to the old contact; run after the response */
  notifyOld: (() => Promise<void>) | null
}

export async function contactVerify(ctx: AppContext, user: UserRow, body: ContactVerifyBody, meta: RequestMeta): Promise<ContactSaved> {
  const row = await checkCode(ctx, { challengeId: body.challengeId, code: body.code, purposes: ['contact'], userId: user.id }, meta)
  let before: UserRow
  try {
    before = await ctx.db.transaction(async (tx) => {
      const nowMs = ctx.now()
      if (!(await markUsed(tx, row.id, nowMs))) throw codeInvalid()
      const current = await lockUser(tx, user.id)
      if (!current) throw codeInvalid()
      await tx
        .update(users)
        .set({ ...contactColumns(row, new Date(nowMs)), updatedAt: sql`now()` })
        .where(eq(users.id, user.id))
      // A reset or claim code already sent to the replaced contact dies with it (AUTH-2)
      const replaced = row.channel === 'sms' ? current.phone : current.email
      if (replaced !== null && replaced.toLowerCase() !== row.destination.toLowerCase()) await voidCodesToOldContact(tx, user.id, replaced, nowMs)
      return current
    })
  } catch (error) {
    const constraint = uniqueViolation(error)
    if (constraint === 'users_phone_key' || constraint === 'users_email_key') {
      if (constraint === 'users_phone_key') await flagSelfReferral(ctx, user, row.destination, meta)
      throw new HttpError('CONTACT_IN_USE', AUTH_MESSAGES.contactInUse)
    }
    throw error
  }

  const [after] = await ctx.db.select().from(users).where(eq(users.id, user.id))
  if (!after) throw new Error(`user ${user.id} vanished after a contact change`)
  const old = row.channel === 'sms' ? before.phone : before.email
  const changed = old !== null && old !== row.destination
  const notifyOld = changed
    ? async () => {
        const channel = row.channel
        // In production an unconfigured provider is tried anyway, so the failure is recorded as such
        const live = (await providerReady(ctx, channel)) || isProduction(ctx)
        const what = channel === 'sms' ? 'phone number' : 'email address'
        await sendNow(
          ctx,
          {
            channel,
            to: old,
            toName: greetingName(after),
            subject: `Your Raffle Win ${what} was changed`,
            text: `The ${what} on your Raffle Win account was changed to ${maskIdentifier({ kind: channel === 'sms' ? 'phone' : 'email', value: row.destination })}. If you did not do this, reset your password now.`,
            purpose: 'contact_notice',
            userId: user.id,
            refType: 'auth_challenge',
            refId: row.id,
          },
          live,
        )
      }
    : null
  ctx.log.info({ userId: user.id, channel: row.channel, replaced: changed }, 'contact verified')
  return { profile: await getProfile(ctx, after), notifyOld }
}

/** POST /v1/account/password: the current password, then the new one; every other session ends */
export async function changePassword(ctx: AppContext, user: UserRow, sessionId: string, body: PasswordChangeBody, meta: RequestMeta): Promise<void> {
  if (user.passwordHash === null) throw noPasswordYet()
  refusePasswordLikeContact(body.next, [user.phone, user.email], 'next')
  await checkOwnPassword(ctx, user, body.current, 'current', meta)
  const passwordHash = await hashPlayerPassword(body.next)
  await ctx.db.transaction(async (tx) => {
    const current = await lockUser(tx, user.id)
    if (!current) throw new Error(`user ${user.id} vanished while changing the password`)
    await setPassword(ctx, tx, current, passwordHash, meta)
    await revokeSessions(tx, user.id, 'password_changed', ctx.now(), sessionId)
  })
}
