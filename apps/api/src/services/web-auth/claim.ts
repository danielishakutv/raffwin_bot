/**
 * The Telegram-era accounts (spec 1.5, 8.1.10 to 8.1.13): an account link from
 * the old bot, and the first password of someone signed in through Telegram.
 *
 *   POST /v1/auth/claim/check      whose account the link is for
 *   POST /v1/auth/claim/complete   sets the password; when the account has no
 *                                  verified phone or email, a code goes to the
 *                                  `identifier` given first (purpose
 *                                  'claim_contact') and the claim finishes in
 *                                  /auth/signup/verify
 *   POST /v1/account/password/first  the same, for a session from /auth/telegram,
 *                                  except that a contact already on another
 *                                  account is refused at once (409
 *                                  CONTACT_IN_USE) and no code is sent
 *
 * Balance, entries and referrals stay on the row. A link is void once the
 * account has a password (409 "This account is already set up. Sign in.").
 */
import { AUTH_MESSAGES, maskPhone, type ClaimCheck } from '@raffwin/shared'
import type { ClaimCheckBody, ClaimCompleteBody, PasswordFirstBody } from '@raffwin/shared/web-auth'
import type { AppContext, RequestMeta } from '../../context'
import { accountClaimTokens, users, type UserRow } from '../../db/schema'
import { eq } from 'drizzle-orm'
import { HttpError } from '../../lib/http-error'
import { requireIdentifier } from '../../lib/identifier'
import { hashPlayerPassword } from '../../lib/password-hash'
import { recordSecurityEvent } from '../../lib/security-events'
import { findAccount, greetingName, lockUser, refusePasswordLikeContact, refuseReservedEmail, revokeSessions, setPassword, suspended } from './accounts'
import { startChallenge, type StartedChallenge } from './challenges'
import { claimTokenHash, liveClaimToken } from './claim-tokens'
import { openSession, type IssuedSession } from './sessions'

export type SessionOrChallenge = { kind: 'session'; session: IssuedSession } | { kind: 'challenge'; started: StartedChallenge }

const LINK_INVALID = 'This account link has expired or was already used. Open the old Raffle Win bot on Telegram to get a new one.'

function alreadySetUp(): HttpError {
  return new HttpError('ALREADY_REGISTERED', AUTH_MESSAGES.alreadySetUp)
}

function hasVerifiedContact(user: Pick<UserRow, 'phone' | 'phoneVerifiedAt' | 'email' | 'emailVerifiedAt'>): boolean {
  return (user.phone !== null && user.phoneVerifiedAt !== null) || (user.email !== null && user.emailVerifiedAt !== null)
}

/**
 * The link's account. 409 when the account already has a password (whatever
 * the state of the link, spec 8.1.13); 404 (recorded) when the link is
 * unknown, used, replaced or expired.
 */
async function accountOfLink(ctx: AppContext, token: string, meta: RequestMeta): Promise<{ tokenId: string; user: UserRow }> {
  const [found] = await ctx.db
    .select({ token: accountClaimTokens, user: users })
    .from(accountClaimTokens)
    .innerJoin(users, eq(users.id, accountClaimTokens.userId))
    .where(eq(accountClaimTokens.tokenHash, claimTokenHash(token)))
  if (found && found.user.passwordHash !== null) throw alreadySetUp()
  const live = found && !found.token.usedAt && !found.token.voidedAt && found.token.expiresAt.getTime() > ctx.now()
  if (!found || !live) {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: 'low',
      category: 'account',
      kind: found ? 'claim_link_spent' : 'claim_link_unknown',
      ipHash: meta.ipHash,
      route: meta.route,
      userId: found?.user.id ?? null,
      requestId: meta.requestId,
    })
    throw new HttpError('NOT_FOUND', LINK_INVALID)
  }
  return { tokenId: found.token.id, user: found.user }
}

export async function claimCheck(ctx: AppContext, body: ClaimCheckBody, meta: RequestMeta): Promise<ClaimCheck> {
  const { user } = await accountOfLink(ctx, body.token, meta)
  return {
    name: greetingName(user) ?? 'Raffle Win player',
    maskedPhone: user.phone ? maskPhone(user.phone) : null,
    needsContact: !hasVerifiedContact(user),
    balance: user.balanceCache,
  }
}

/** Sets the first password at once (the account can already be reached), in one transaction with every rule of spec 8.1.10 */
async function setFirstPassword(ctx: AppContext, owner: UserRow, password: string, meta: RequestMeta, claimTokenId: string | null): Promise<IssuedSession> {
  refusePasswordLikeContact(password, [owner.phone, owner.email])
  const userId = owner.id
  const passwordHash = await hashPlayerPassword(password)
  const user = await ctx.db.transaction(async (tx) => {
    const nowMs = ctx.now()
    if (claimTokenId && !(await liveClaimToken(tx, { id: claimTokenId }, nowMs, true))) throw new HttpError('NOT_FOUND', LINK_INVALID)
    const current = await lockUser(tx, userId)
    if (!current) throw new HttpError('NOT_FOUND', LINK_INVALID)
    if (current.passwordHash !== null) throw alreadySetUp()
    if (current.status !== 'active') throw suspended()
    const saved = await setPassword(ctx, tx, current, passwordHash, meta)
    await revokeSessions(tx, userId, 'password_set', nowMs)
    return saved
  })
  return openSession(ctx, user, meta)
}

/**
 * A code to the contact the person gives, before the password is set (purpose
 * 'claim_contact'). `refuseTaken`: a contact already on another account is
 * refused before any code goes out (startChallenge refuseIfOnAnotherAccount).
 */
async function contactFirst(
  ctx: AppContext,
  user: UserRow,
  raw: string | undefined,
  password: string,
  meta: RequestMeta,
  claimTokenId: string | null,
  refuseTaken: boolean,
): Promise<StartedChallenge> {
  if (!raw) {
    const message = 'Add your phone number or email, so you can sign in with it.'
    throw new HttpError('INVALID_INPUT', message, { identifier: message })
  }
  const id = requireIdentifier(raw)
  refuseReservedEmail(ctx, id)
  const passwordHash = await hashPlayerPassword(password)
  // A claim link says whether the contact is on another account only after the code proves it is theirs
  // (spec 8.1.9); /account/password/first says so at once instead (refuseTaken), after the same limits
  const known = (await findAccount(ctx.db, id)) !== null
  return startChallenge(
    ctx,
    {
      purpose: 'claim_contact',
      identifier: id,
      userId: user.id,
      verifiable: true,
      payload: claimTokenId ? { passwordHash, claimTokenId } : { passwordHash },
      destinationKnown: known,
      toName: greetingName(user),
      refuseIfOnAnotherAccount: refuseTaken,
    },
    meta,
  )
}

export async function claimComplete(ctx: AppContext, body: ClaimCompleteBody, meta: RequestMeta): Promise<SessionOrChallenge> {
  const { tokenId, user } = await accountOfLink(ctx, body.token, meta)
  if (user.status !== 'active') throw suspended()
  if (hasVerifiedContact(user)) return { kind: 'session', session: await setFirstPassword(ctx, user, body.password, meta, tokenId) }
  return { kind: 'challenge', started: await contactFirst(ctx, user, body.identifier, body.password, meta, tokenId, false) }
}

export async function passwordFirst(ctx: AppContext, user: UserRow, body: PasswordFirstBody, meta: RequestMeta): Promise<SessionOrChallenge> {
  if (user.passwordHash !== null) throw alreadySetUp()
  if (hasVerifiedContact(user)) return { kind: 'session', session: await setFirstPassword(ctx, user, body.password, meta, null) }
  // One account per person: a contact verified on another account is refused before a code goes to its owner
  return { kind: 'challenge', started: await contactFirst(ctx, user, body.identifier, body.password, meta, null, true) }
}
