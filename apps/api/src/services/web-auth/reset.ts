/**
 * Forgotten password (spec 1.4, 1.5 and 8.1.6).
 *
 * POST /v1/auth/reset/start answers the same Challenge for every identifier.
 * For one on no account the row is a decoy: nothing is sent and no code will
 * ever verify it. A Telegram-era account with its phone on record can use
 * this to set its first password (claim path 1): it ends claimed.
 *
 * POST /v1/auth/reset/verify accepts only 'reset' challenges, sets the
 * password (spec 8.1.10), ends every session and opens a new one.
 */
import { validatePassword } from '@raffwin/shared'
import type { ResetStartBody, ResetVerifyBody } from '@raffwin/shared/web-auth'
import type { AppContext, RequestMeta } from '../../context'
import { HttpError } from '../../lib/http-error'
import { requireIdentifier } from '../../lib/identifier'
import { hashPlayerPassword } from '../../lib/password-hash'
import { findAccount, greetingName, lockUser, revokeSessions, setPassword, stillAccountContact, suspended } from './accounts'
import { checkCode, codeInvalid, markUsed, startChallenge, type StartedChallenge } from './challenges'
import { openSession, type IssuedSession } from './sessions'

export async function resetStart(ctx: AppContext, body: ResetStartBody, meta: RequestMeta): Promise<StartedChallenge> {
  const id = requireIdentifier(body.identifier)
  const existing = await findAccount(ctx.db, id)
  return startChallenge(
    ctx,
    {
      purpose: 'reset',
      identifier: id,
      userId: existing?.id ?? null,
      verifiable: existing !== null,
      decoyMessage: 'nothing',
      payload: null,
      destinationKnown: existing !== null,
      toName: existing ? greetingName(existing) : null,
    },
    meta,
  )
}

export async function resetVerify(ctx: AppContext, body: ResetVerifyBody, meta: RequestMeta): Promise<IssuedSession> {
  const row = await checkCode(ctx, { challengeId: body.challengeId, code: body.code, purposes: ['reset'] }, meta)
  if (!row.userId) throw codeInvalid()
  const userId = row.userId
  // The rule that needs the sign-in name: the password may not be the phone or email it was sent to
  const problem = validatePassword(body.password, row.destination)
  if (problem) throw new HttpError('INVALID_INPUT', problem, { password: problem })
  const passwordHash = await hashPlayerPassword(body.password)

  const user = await ctx.db.transaction(async (tx) => {
    const nowMs = ctx.now()
    if (!(await markUsed(tx, row.id, nowMs))) throw codeInvalid()
    const current = await lockUser(tx, userId)
    if (!current) throw codeInvalid()
    // The code went to a phone or email the account has since moved away from (AUTH-2)
    if (!stillAccountContact(row, current)) throw codeInvalid()
    if (current.status !== 'active') throw suspended()
    const saved = await setPassword(ctx, tx, current, passwordHash, meta)
    await revokeSessions(tx, userId, 'password_reset', nowMs)
    return saved
  })
  return openSession(ctx, user, meta)
}
