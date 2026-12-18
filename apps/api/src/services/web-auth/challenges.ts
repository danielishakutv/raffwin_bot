/**
 * One-time codes (spec 1.3 and 8.1.7): the auth_challenges rows behind
 * sign-up, claim, reset and contact changes.
 *
 *   - 6 digits, 10 minutes, stored only as sha256("<challengeId>:<code>").
 *   - Five tries per challenge. The try counter is raised by one conditional
 *     UPDATE ... WHERE attempts < 5 AND used_at IS NULL RETURNING before the
 *     comparison, so parallel guesses can never get a sixth try.
 *   - A resend replaces the code (a new 10 minutes), never restores tries,
 *     waits 60 s and stops at 3 messages per challenge.
 *   - A challenge is used once: used_at is set in the transaction that does
 *     the work (markUsed), guarded by used_at IS NULL.
 *   - The payload (a password hash, a name) is set to null on use or expiry.
 *   - A challenge with no code hash is a decoy (spec 1.4 and 8.1.6): the
 *     identifier already has an account (sign-up) or has none (reset). It is
 *     written, limited and resent exactly like a real one; no code verifies it.
 *
 * Delivery is after the response (delivery.ts). Outside production, while
 * the channel's provider is not configured, the code comes back as devCode
 * (a decoy gets a random devCode that does not verify, so the answer has the
 * same shape); production answers 409 NOT_READY instead.
 */
import { randomUUID } from 'node:crypto'
import { and, eq, isNull, lt, sql } from 'drizzle-orm'
import { AUTH_MESSAGES, CODE_INVALID_MESSAGE, CODE_MAX_ATTEMPTS, CODE_MAX_SENDS, CODE_RESEND_SECONDS, CODE_TTL_MINUTES, maskIdentifier, type Challenge, type Identifier } from '@raffwin/shared'
import type { AppContext, RequestMeta } from '../../context'
import { lockNotAvailable, type Db } from '../../db/client'
import { authChallenges, type AuthChallengePayload, type AuthChallengePurpose } from '../../db/schema'
import { newOneTimeCode, oneTimeCodeHash, sameHex } from '../../lib/crypto'
import { HttpError } from '../../lib/http-error'
import { recordSecurityEvent } from '../../lib/security-events'
import { findAccount } from './accounts'
import { channelFor, isProduction, providerReady, sendNow, type CodeChannel } from './delivery'
import { codeRefusal, lockDestination, noteRefusal, refuse, smsDayDecision, type CodeRefusal } from './limits'

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]
export type ChallengeRow = typeof authChallenges.$inferSelect

/** What the person is sent for a challenge */
type MessageKind = 'code' | 'already_have_account' | 'nothing'

/** A challenge made and answered; `deliver` sends its message and must run after the response (afterResponse) */
export interface StartedChallenge {
  challenge: Challenge
  deliver: () => Promise<void>
}

export interface NewChallenge {
  purpose: Exclude<AuthChallengePurpose, 'admin_email'>
  identifier: Identifier
  /** The account concerned (claim, claim_contact, contact, a known reset) */
  userId: string | null
  /** False for a decoy: no code will ever verify it */
  verifiable: boolean
  /** For a decoy sign-up the person is told they already have an account; for a decoy reset nothing is sent */
  decoyMessage?: 'already_have_account' | 'nothing'
  payload: AuthChallengePayload | null
  /** The destination is on an account: decides which SMS day cap it draws on */
  destinationKnown: boolean
  toName?: string | null
  /**
   * Refuse with CONTACT_IN_USE, sending nothing, when the destination is
   * already on an account other than `userId` (one account per person).
   * Checked after the limits, under the destination lock, and the refusal is
   * written as a spent challenge, so asking costs the same as a code would.
   */
  refuseIfOnAnotherAccount?: boolean
}

/** The answer when a phone or email is already on another account */
export function contactInUse(): HttpError {
  return new HttpError('CONTACT_IN_USE', AUTH_MESSAGES.contactInUse, { identifier: AUTH_MESSAGES.contactInUse })
}

export function codeInvalid(): HttpError {
  return new HttpError('CODE_INVALID', CODE_INVALID_MESSAGE)
}

function notReady(channel: CodeChannel): HttpError {
  return new HttpError('NOT_READY', channel === 'sms' ? AUTH_MESSAGES.phoneUnavailable : AUTH_MESSAGES.emailUnavailable)
}

function messageKind(row: Pick<ChallengeRow, 'codeHash' | 'purpose' | 'userId'>): MessageKind {
  if (row.codeHash) return 'code'
  return row.purpose === 'signup' ? 'already_have_account' : 'nothing'
}

const USE_FOR: Record<NewChallenge['purpose'], string> = {
  signup: 'to finish creating your account',
  claim: 'to finish setting up your account',
  claim_contact: 'to finish setting up your account',
  reset: 'to set a new password',
  contact: 'to confirm this number or email on your account',
}

function codeText(purpose: NewChallenge['purpose'], code: string): string {
  return `Your Raffle Win code is ${code}. Use it ${USE_FOR[purpose]}. It works for ${CODE_TTL_MINUTES} minutes. Did not ask for it? Ignore this message.`
}

/**
 * Sends (or, in development and test with no provider, records as skipped)
 * what this challenge's person should get. `held`: an SMS day cap is spent
 * for numbers on no account (smsDayDecision), so nothing goes out and the
 * record says why.
 */
async function deliverFor(
  ctx: AppContext,
  row: Pick<ChallengeRow, 'id' | 'purpose' | 'channel' | 'destination' | 'userId' | 'codeHash'>,
  code: string | null,
  live: boolean,
  toName: string | null,
  held = false,
): Promise<void> {
  const kind = messageKind(row)
  if (kind === 'nothing') return
  const purpose = row.purpose as NewChallenge['purpose']
  const text = kind === 'code' && code ? codeText(purpose, code) : AUTH_MESSAGES.alreadyHaveAccount
  await sendNow(
    ctx,
    {
      channel: row.channel,
      to: row.destination,
      toName,
      subject: kind === 'code' ? 'Your Raffle Win code' : 'Your Raffle Win account',
      text,
      purpose: kind === 'code' ? 'auth_code' : 'auth_notice',
      userId: row.userId,
      refType: 'auth_challenge',
      refId: row.id,
    },
    live,
    held ? 'daily_cap' : null,
  )
}

function shape(row: Pick<ChallengeRow, 'id' | 'channel' | 'expiresAt' | 'lastSentAt'>, sentTo: string, devCode: string | null): Challenge {
  return {
    challengeId: row.id,
    channel: row.channel,
    sentTo,
    expiresAt: row.expiresAt.getTime(),
    resendAt: row.lastSentAt.getTime() + CODE_RESEND_SECONDS * 1000,
    ...(devCode ? { devCode } : {}),
  }
}

/** The masked destination a challenge row shows ("+234 803 *** 4567") */
function sentToOf(row: Pick<ChallengeRow, 'channel' | 'destination'>): string {
  return maskIdentifier({ kind: row.channel === 'sms' ? 'phone' : 'email', value: row.destination })
}

/**
 * Makes a challenge under the destination lock and every limit, and returns
 * its answer plus the send to run after the response. `extraCheck` runs in
 * the same transaction (the contact change's per-player day limit).
 */
export async function startChallenge(
  ctx: AppContext,
  input: NewChallenge,
  meta: RequestMeta,
  extraCheck?: (tx: Tx, nowMs: number) => Promise<CodeRefusal | null>,
): Promise<StartedChallenge> {
  const channel = channelFor(input.identifier.kind)
  const live = await providerReady(ctx, channel)
  if (!live && isProduction(ctx)) throw notReady(channel)

  const id = randomUUID()
  const code = newOneTimeCode()
  const outcome = await ctx.db.transaction(async (tx) => {
    await lockDestination(tx, input.identifier.value)
    const nowMs = ctx.now()
    const refusal = (extraCheck ? await extraCheck(tx, nowMs) : null) ?? (await codeRefusal(tx, { destination: input.identifier.value, ipHash: meta.ipHash, nowMs }))
    if (refusal) return { kind: 'refused' as const, refusal }
    if (input.refuseIfOnAnotherAccount) {
      const owner = await findAccount(tx, input.identifier)
      if (owner && owner.id !== input.userId) {
        // Spent at once and nothing sent (send_count 0, so no SMS day cap is drawn on),
        // but counted by the destination and IP limits like any other request
        const now = new Date(nowMs)
        await tx.insert(authChallenges).values({
          id,
          purpose: input.purpose,
          channel,
          destination: input.identifier.value,
          userId: input.userId,
          codeHash: null,
          payload: null,
          sendCount: 0,
          destinationKnown: true,
          ipHash: meta.ipHash,
          userAgent: meta.userAgent?.slice(0, 400) ?? null,
          lastSentAt: now,
          expiresAt: now,
          usedAt: now,
          createdAt: now,
        })
        return { kind: 'in_use' as const }
      }
    }
    const day = channel === 'sms' ? await smsDayDecision(tx, input.destinationKnown, nowMs) : ({ kind: 'room' } as const)
    if (day.kind === 'refuse') return { kind: 'refused' as const, refusal: day.refusal }
    const now = new Date(nowMs)
    const [row] = await tx
      .insert(authChallenges)
      .values({
        id,
        purpose: input.purpose,
        channel,
        destination: input.identifier.value,
        userId: input.userId,
        codeHash: input.verifiable ? oneTimeCodeHash(id, code) : null,
        payload: input.payload,
        destinationKnown: input.destinationKnown,
        ipHash: meta.ipHash,
        userAgent: meta.userAgent?.slice(0, 400) ?? null,
        lastSentAt: now,
        expiresAt: new Date(nowMs + CODE_TTL_MINUTES * 60_000),
        createdAt: now,
      })
      .returning()
    if (!row) throw new Error('challenge insert returned no row')
    return { kind: 'made' as const, row, held: day.kind === 'hold' ? day.refusal : null }
  })
  if (outcome.kind === 'refused') throw await refuse(ctx, outcome.refusal, meta, channel)
  if (outcome.kind === 'in_use') {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: 'low',
      category: 'account',
      kind: 'contact_in_use_refused',
      ipHash: meta.ipHash,
      route: meta.route,
      userId: input.userId,
      requestId: meta.requestId,
      details: { challengeId: id, purpose: input.purpose, channel },
      actionTaken: 'blocked',
    })
    throw contactInUse()
  }
  // Held by the day cap: the answer is the usual one, the admin alert is raised all the same
  if (outcome.held) await noteRefusal(ctx, outcome.held, meta, channel)

  const row = outcome.row
  const held = outcome.held !== null
  // A decoy's devCode is random and verifies nothing: the answer looks the same either way
  const devCode = live ? null : input.verifiable ? code : newOneTimeCode()
  const toName = input.toName ?? null
  return {
    challenge: shape(row, maskIdentifier(input.identifier), devCode),
    deliver: () => deliverFor(ctx, row, input.verifiable ? code : null, live, toName, held),
  }
}

const RESEND_BUSY = 'This code is already being sent again. Try again in a moment.'

/** The challenge row, locked for this transaction without waiting: 429 when another resend holds it */
async function challengeForResend(tx: Tx, challengeId: string): Promise<ChallengeRow | undefined> {
  try {
    const [current] = await tx.select().from(authChallenges).where(eq(authChallenges.id, challengeId)).for('update', { noWait: true })
    return current
  } catch (error) {
    if (lockNotAvailable(error)) throw new HttpError('RATE_LIMITED', RESEND_BUSY)
    throw error
  }
}

/**
 * POST /v1/auth/code/resend. A new code for the same challenge (a decoy gets
 * its message again, or nothing, like the first time). Refused while the
 * challenge is used, expired or out of tries (CODE_INVALID), within 60 s of
 * the last send or after the third (RATE_LIMITED).
 */
export async function resendChallenge(ctx: AppContext, challengeId: string, meta: RequestMeta): Promise<StartedChallenge> {
  const code = newOneTimeCode()
  // Whether the channel's provider works is read BEFORE the row is locked: it may read the
  // integrations through another pooled connection, and code checks (checkCode) wait on this
  // row while holding theirs, so a holder that needed a second connection could freeze the
  // pool (lib/locks.ts). A challenge's channel never changes, so reading it unlocked is exact.
  const [pre] = await ctx.db.select({ channel: authChallenges.channel }).from(authChallenges).where(eq(authChallenges.id, challengeId)).limit(1)
  if (!pre) throw codeInvalid()
  const live = await providerReady(ctx, pre.channel)
  const outcome = await ctx.db.transaction(async (tx) => {
    // NOWAIT: a second resend of the same challenge meanwhile is answered 429 instead of queueing (the
    // route needs no sign-in). From here to commit everything runs on tx only, so the code checks that
    // wait on this row are behind a holder that always finishes.
    const current = await challengeForResend(tx, challengeId)
    const nowMs = ctx.now()
    if (!current || current.usedAt || current.attempts >= CODE_MAX_ATTEMPTS || current.expiresAt.getTime() <= nowMs || current.purpose === 'admin_email') {
      return { kind: 'invalid' as const }
    }
    const waitMs = current.lastSentAt.getTime() + CODE_RESEND_SECONDS * 1000 - nowMs
    if (waitMs > 0) {
      const s = Math.ceil(waitMs / 1000)
      const refusal: CodeRefusal = { message: `Wait ${s} second${s === 1 ? '' : 's'} before asking for another code.`, reason: 'resend_wait', alert: false }
      return { kind: 'refused' as const, refusal, channel: current.channel }
    }
    if (current.sendCount >= CODE_MAX_SENDS) {
      const refusal: CodeRefusal = { message: 'No more codes can be sent for this request. Start again in a few minutes.', reason: 'resend_max', alert: false }
      return { kind: 'refused' as const, refusal, channel: current.channel }
    }
    if (!live && isProduction(ctx)) return { kind: 'not_ready' as const, channel: current.channel }
    // Every SMS challenge, decoys included, answers the day caps the same way as at the start
    const day = current.channel === 'sms' ? await smsDayDecision(tx, current.destinationKnown, nowMs) : ({ kind: 'room' } as const)
    if (day.kind === 'refuse') return { kind: 'refused' as const, refusal: day.refusal, channel: current.channel }
    const [row] = await tx
      .update(authChallenges)
      .set({
        codeHash: current.codeHash ? oneTimeCodeHash(current.id, code) : null,
        sendCount: sql`${authChallenges.sendCount} + 1`,
        lastSentAt: new Date(nowMs),
        expiresAt: new Date(nowMs + CODE_TTL_MINUTES * 60_000),
      })
      .where(eq(authChallenges.id, current.id))
      .returning()
    if (!row) throw new Error('challenge update returned no row')
    return { kind: 'resent' as const, row, held: day.kind === 'hold' ? day.refusal : null }
  })
  if (outcome.kind === 'invalid') throw codeInvalid()
  if (outcome.kind === 'not_ready') throw notReady(outcome.channel)
  if (outcome.kind === 'refused') throw await refuse(ctx, outcome.refusal, meta, outcome.channel)

  const { row } = outcome
  if (outcome.held) await noteRefusal(ctx, outcome.held, meta, row.channel)
  const held = outcome.held !== null
  const verifiable = row.codeHash !== null
  const devCode = live ? null : verifiable ? code : newOneTimeCode()
  return {
    challenge: shape(row, sentToOf(row), devCode),
    deliver: () => deliverFor(ctx, row, verifiable ? code : null, live, null, held),
  }
}

/**
 * Checks a code against a challenge. The try is counted first, atomically;
 * then the purpose (and for 'contact' the caller), expiry and the code are
 * checked. Every failure is the same CODE_INVALID. Returns the row, still
 * unused: the caller does the work and calls markUsed in its transaction.
 */
export async function checkCode(
  ctx: AppContext,
  input: { challengeId: string; code: string; purposes: readonly ChallengeRow['purpose'][]; userId?: string },
  meta: RequestMeta,
): Promise<ChallengeRow> {
  const [row] = await ctx.db
    .update(authChallenges)
    .set({ attempts: sql`${authChallenges.attempts} + 1` })
    .where(and(eq(authChallenges.id, input.challengeId), lt(authChallenges.attempts, CODE_MAX_ATTEMPTS), isNull(authChallenges.usedAt)))
    .returning()
  if (!row) throw codeInvalid()

  const nowMs = ctx.now()
  const expired = row.expiresAt.getTime() <= nowMs
  const wrongPlace = !input.purposes.includes(row.purpose) || (row.purpose === 'contact' && row.userId !== input.userId)
  const right = !expired && !wrongPlace && row.codeHash !== null && sameHex(oneTimeCodeHash(row.id, input.code), row.codeHash)
  if (right) return row

  // Spent (out of tries) or expired: the password hash it may carry has no further use
  if (expired || row.attempts >= CODE_MAX_ATTEMPTS) {
    await ctx.db.update(authChallenges).set({ payload: null }).where(eq(authChallenges.id, row.id))
  }
  await recordSecurityEvent(ctx.db, ctx.log, {
    severity: row.attempts >= CODE_MAX_ATTEMPTS ? 'medium' : 'low',
    category: 'account',
    kind: expired ? 'code_expired' : wrongPlace ? 'code_wrong_purpose' : 'code_wrong',
    ipHash: meta.ipHash,
    route: meta.route,
    userId: input.userId ?? null,
    requestId: meta.requestId,
    details: { challengeId: row.id, attempts: row.attempts, purpose: row.purpose },
  })
  throw codeInvalid()
}

/**
 * Marks the challenge used (and forgets its payload) inside the caller's
 * transaction. False when another request used it first: the caller must
 * then abandon its work (CODE_INVALID).
 */
export async function markUsed(tx: Pick<Db, 'update'>, challengeId: string, nowMs: number): Promise<boolean> {
  const rows = await tx
    .update(authChallenges)
    .set({ usedAt: new Date(nowMs), payload: null })
    .where(and(eq(authChallenges.id, challengeId), isNull(authChallenges.usedAt)))
    .returning({ id: authChallenges.id })
  return rows.length === 1
}
