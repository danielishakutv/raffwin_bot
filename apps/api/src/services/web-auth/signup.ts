/**
 * Sign-up on the web (spec 1.4, 1.5 and 8.1), and the end of every claim.
 *
 * POST /v1/auth/signup/start answers the same Challenge whoever the identifier
 * belongs to (spec 1.4, 8.1.6):
 *   on no account                 purpose 'signup': the code creates the account
 *   on a Telegram-era account     purpose 'claim': the code sets the password on
 *   with no password              that same row (claim path 1, "same phone"); the
 *                                 name typed here does not replace the stored one
 *   on an account with a password a decoy: the message says "You already have a
 *                                 Raffle Win account..." and no code verifies it
 *
 * POST /v1/auth/signup/verify accepts 'signup', 'claim' and 'claim_contact'
 * (a claim link or first password that had to verify a contact first).
 */
import { AUTH_MESSAGES, isReferralCode, type SignupVerifyResult } from '@raffwin/shared'
import type { SignupStartBody, SignupVerifyBody } from '@raffwin/shared/web-auth'
import type { AppContext, RequestMeta } from '../../context'
import { uniqueViolation } from '../../db/client'
import { users, type UserRow } from '../../db/schema'
import { newReferralCode } from '../../lib/crypto'
import { HttpError } from '../../lib/http-error'
import { requireIdentifier } from '../../lib/identifier'
import { hashPlayerPassword } from '../../lib/password-hash'
import { generatedUsername, referrerFor } from '../auth'
import { activityFields } from '../engagement'
import { tellReferrerJoined } from '../referral-notices'
import { giveDefaultTags } from '../tags'
import { findAccount, greetingName, lockUser, refuseReservedEmail, revokeSessions, setPassword, stillAccountContact, suspended } from './accounts'
import { checkCode, codeInvalid, markUsed, startChallenge, type ChallengeRow, type StartedChallenge } from './challenges'
import { liveClaimToken } from './claim-tokens'
import { openSession, type IssuedSession } from './sessions'

/** The code a visitor arrived with, upper-cased, or null when it is not a referral code (ignored, never an error) */
function referralCodeOf(raw: string | undefined): string | null {
  const code = raw?.trim().toUpperCase() ?? ''
  return isReferralCode(code) ? code : null
}

function firstWord(name: string): string | null {
  return name.trim().split(/\s+/)[0] || null
}

export async function signupStart(ctx: AppContext, body: SignupStartBody, meta: RequestMeta): Promise<StartedChallenge> {
  const id = requireIdentifier(body.identifier)
  refuseReservedEmail(ctx, id)
  // Hashed before the account is looked up, whatever happens next: every path costs the same
  const passwordHash = await hashPlayerPassword(body.password)
  const existing = await findAccount(ctx.db, id)

  if (!existing) {
    return startChallenge(
      ctx,
      {
        purpose: 'signup',
        identifier: id,
        userId: null,
        verifiable: true,
        payload: { passwordHash, fullName: body.fullName, ref: referralCodeOf(body.ref) },
        destinationKnown: false,
        toName: firstWord(body.fullName),
      },
      meta,
    )
  }
  if (existing.passwordHash === null) {
    return startChallenge(
      ctx,
      { purpose: 'claim', identifier: id, userId: existing.id, verifiable: true, payload: { passwordHash }, destinationKnown: true, toName: greetingName(existing) },
      meta,
    )
  }
  return startChallenge(
    ctx,
    { purpose: 'signup', identifier: id, userId: null, verifiable: false, decoyMessage: 'already_have_account', payload: null, destinationKnown: true, toName: greetingName(existing) },
    meta,
  )
}

export async function signupVerify(ctx: AppContext, body: SignupVerifyBody, meta: RequestMeta): Promise<{ session: IssuedSession; result: Omit<SignupVerifyResult, keyof IssuedSession['body']> }> {
  const row = await checkCode(ctx, { challengeId: body.challengeId, code: body.code, purposes: ['signup', 'claim', 'claim_contact'] }, meta)
  if (row.purpose === 'signup') return { session: await createAccount(ctx, row, meta), result: { claimed: false } }
  return { session: await finishClaim(ctx, row, meta), result: { claimed: true } }
}

function contactInUse(): HttpError {
  return new HttpError('CONTACT_IN_USE', AUTH_MESSAGES.contactInUse)
}

/** The verified contact a challenge proved, as users columns */
export function contactColumns(row: Pick<ChallengeRow, 'channel' | 'destination'>, at: Date): Partial<typeof users.$inferInsert> {
  return row.channel === 'sms' ? { phone: row.destination, phoneVerifiedAt: at } : { email: row.destination, emailVerifiedAt: at }
}

/**
 * Creates the complete account in one transaction with the challenge's use:
 * generated username, the typed name, a referral code, the referrer from
 * `ref` (bound once, at creation), the verified contact, the password,
 * contact_email on (spec 8.3.2). Then the default tags, the referrer's
 * message and a session.
 */
async function createAccount(ctx: AppContext, row: ChallengeRow, meta: RequestMeta): Promise<IssuedSession> {
  const payload = row.payload
  if (!payload?.passwordHash || !payload.fullName) throw codeInvalid()
  const referrerId = payload.ref ? await referrerFor(ctx, payload.ref, meta) : null
  const activity = await activityFields(ctx)

  const user = await ctx.db.transaction(async (tx) => {
    const nowMs = ctx.now()
    if (!(await markUsed(tx, row.id, nowMs))) throw codeInvalid()
    const now = new Date(nowMs)
    let username = generatedUsername()
    let code = newReferralCode()
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        // A savepoint per attempt: a unique violation must not abort the whole transaction
        const [created] = await tx.transaction((sp) =>
          sp
            .insert(users)
            .values({
              telegramId: null,
              ...activity,
              username,
              fullName: payload.fullName as string,
              referralCode: code,
              referredByUserId: referrerId,
              referredAt: referrerId ? now : null,
              signedUpAt: now,
              signupChannel: row.channel === 'sms' ? 'phone' : 'email',
              ...contactColumns(row, now),
              passwordHash: payload.passwordHash as string,
              passwordSetAt: now,
              contactEmail: true,
            })
            .returning(),
        )
        if (created) return created
      } catch (error) {
        const constraint = uniqueViolation(error)
        if (constraint === 'users_username_key') username = generatedUsername()
        else if (constraint === 'users_referral_code_key') code = newReferralCode()
        // Someone else verified this contact onto an account since the code was sent
        else if (constraint === 'users_phone_key' || constraint === 'users_email_key') throw contactInUse()
        else throw error
      }
    }
    throw new Error(`could not create an account after 8 attempts (challenge ${row.id})`)
  })

  // A missing default tag only matters for raffles limited to it; the sign-up stands either way
  await giveDefaultTags(ctx.db, user.id).catch((error: unknown) => ctx.log.error({ err: error, userId: user.id }, 'could not give the default tags; the sign-up stands'))
  if (referrerId) {
    await tellReferrerJoined(ctx, ctx.db, referrerId, user).catch((error: unknown) =>
      ctx.log.error({ err: error, userId: user.id, referrerId }, 'could not queue the referrer message; the sign-up stands'),
    )
  }
  return openSession(ctx, user, meta)
}

/**
 * The end of a claim (spec 1.5, 8.1.10): the password goes on the existing
 * row, keeping its balance, entries and referrals. For 'claim_contact' the
 * contact the code proved is saved too (and, for a claim link, the link must
 * still be live). Every other session ends; a new one is opened.
 */
async function finishClaim(ctx: AppContext, row: ChallengeRow, meta: RequestMeta): Promise<IssuedSession> {
  const payload = row.payload
  if (!payload?.passwordHash || !row.userId) throw codeInvalid()
  const userId = row.userId
  const passwordHash = payload.passwordHash
  let user: UserRow
  try {
    user = await ctx.db.transaction(async (tx) => {
      const nowMs = ctx.now()
      if (!(await markUsed(tx, row.id, nowMs))) throw codeInvalid()
      const current = await lockUser(tx, userId)
      if (!current) throw codeInvalid()
      // A same-phone claim proves the contact on record; one replaced since then proves nothing (AUTH-2).
      // claim_contact codes go to a new contact by design, so they are not checked here.
      if (row.purpose === 'claim' && !stillAccountContact(row, current)) throw codeInvalid()
      if (current.passwordHash !== null) throw new HttpError('ALREADY_REGISTERED', AUTH_MESSAGES.alreadySetUp)
      if (current.status !== 'active') throw suspended()
      if (row.purpose === 'claim_contact' && typeof payload.claimTokenId === 'string') {
        if (!(await liveClaimToken(tx, { id: payload.claimTokenId }, nowMs, true))) throw new HttpError('ALREADY_REGISTERED', AUTH_MESSAGES.alreadySetUp)
      }
      const extra = row.purpose === 'claim_contact' ? contactColumns(row, new Date(nowMs)) : {}
      const saved = await setPassword(ctx, tx, current, passwordHash, meta, extra)
      await revokeSessions(tx, userId, 'password_set', nowMs)
      return saved
    })
  } catch (error) {
    const constraint = uniqueViolation(error)
    if (constraint === 'users_phone_key' || constraint === 'users_email_key') throw contactInUse()
    throw error
  }
  ctx.log.info({ userId: user.id, purpose: row.purpose, requestId: meta.requestId }, 'account claimed on the web')
  return openSession(ctx, user, meta)
}
