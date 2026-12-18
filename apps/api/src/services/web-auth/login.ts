/**
 * POST /v1/auth/login (spec 1.4 and 8.1.5): phone or email plus password.
 *
 * Every refusal is LOGIN_FAILED "Those details are not right.", whether the
 * account does not exist, has no password yet, or the password is wrong, and
 * every path runs exactly one argon2 verify (a dummy hash when there is no
 * password to check). The attempt holds an advisory lock on the identifier
 * hash, so the failure count it reads and the failure it writes cannot
 * interleave with a parallel guess; a parallel attempt is refused with 429
 * RATE_LIMITED (LOGIN_BUSY) rather than queued.
 */
import { loginLockedMessage, LOGIN_FAILED_MESSAGE } from '@raffwin/shared'
import type { LoginBody } from '@raffwin/shared/web-auth'
import type { AppContext, RequestMeta } from '../../context'
import type { UserRow } from '../../db/schema'
import { HttpError } from '../../lib/http-error'
import { requireIdentifier } from '../../lib/identifier'
import { verifyPlayerPassword } from '../../lib/password-hash'
import { recordSecurityEvent } from '../../lib/security-events'
import { findAccount, suspended } from './accounts'
import { identifierKey, lockedUntil, lockKey, minutesLeft, recordFailure, recordLocked } from './login-lock'
import { openSession, type IssuedSession } from './sessions'

type Outcome = { kind: 'ok'; user: UserRow } | { kind: 'failed' } | { kind: 'locked'; until: number }

export async function login(ctx: AppContext, body: LoginBody, meta: RequestMeta): Promise<IssuedSession> {
  const id = requireIdentifier(body.identifier)
  const key = identifierKey(id.value)

  const outcome: Outcome = await ctx.db.transaction(async (tx) => {
    await lockKey(tx, key)
    const nowMs = ctx.now()
    const until = await lockedUntil(tx, key, meta.ipHash, nowMs)
    if (until) {
      // Locked: the password is not checked, but the same work is done
      await verifyPlayerPassword(null, body.password)
      await recordLocked(ctx, tx, key, meta, nowMs, until)
      return { kind: 'locked', until }
    }
    const user = await findAccount(tx, id)
    const ok = await verifyPlayerPassword(user?.passwordHash ?? null, body.password)
    if (ok && user) return { kind: 'ok', user }
    await recordFailure(ctx, tx, key, meta, nowMs, user?.id ?? null)
    // This failure may be the one that locks the identifier: say so now rather than on the next try
    const after = await lockedUntil(tx, key, meta.ipHash, nowMs)
    return after ? { kind: 'locked', until: after } : { kind: 'failed' }
  })

  if (outcome.kind === 'locked') throw new HttpError('LOGIN_FAILED', loginLockedMessage(minutesLeft(outcome.until, ctx.now())))
  if (outcome.kind === 'failed') throw new HttpError('LOGIN_FAILED', LOGIN_FAILED_MESSAGE)

  const user = outcome.user
  if (user.status !== 'active') {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: 'medium',
      category: 'auth',
      kind: 'login_while_suspended',
      ipHash: meta.ipHash,
      route: meta.route,
      userId: user.id,
      requestId: meta.requestId,
      details: { status: user.status },
      actionTaken: 'blocked',
    })
    throw suspended()
  }
  return openSession(ctx, user, meta)
}
