/**
 * Database-backed limits on one-time codes (spec 1.3 and 8.1.8). They count
 * auth_challenges rows, so they hold across processes and restarts, unlike
 * the per-process express-rate-limit counters in app.ts.
 *
 *   per destination   3 challenges an hour, 8 in 24 hours, under an advisory
 *                     lock on the destination so two requests cannot both
 *                     take the last place (the second is refused, 429)
 *   per IP hash       setting auth.ip_hourly_cap (default 30) an hour
 *   SMS per day       setting auth.sms_daily_cap for numbers on no account,
 *                     auth.sms_daily_cap_known for numbers on an account
 *                     (a Lagos day; resends count; reaching either raises the
 *                     admin alert sms_daily_cap once a day). smsDayDecision
 *                     answers so the two caps never reveal which numbers
 *                     have an account.
 *   contact changes   5 a day per player (spec 8.1.8)
 *
 * Every row counts, including challenges no code can verify (an identifier
 * that already has an account, a reset for nobody), so a limit answers the
 * same way whoever the identifier belongs to (spec 8.1.6). The daily SMS caps
 * count only messages that were really sent: a reset for an unknown number
 * sends nothing, and must not be able to use up the budget sign-ups need.
 */
import { and, eq, gte, sql } from 'drizzle-orm'
import type { AppContext } from '../../context'
import type { Db } from '../../db/client'
import { authChallenges } from '../../db/schema'
import { HttpError } from '../../lib/http-error'
import { LOCK_KEYS, tryLockOrBusy } from '../../lib/locks'
import { recordSecurityEvent } from '../../lib/security-events'
import type { RequestMeta } from '../../context'
import { raiseAdminAlert } from '../admin-alerts'
import { getSetting } from '../settings'
import type { CodeChannel } from './delivery'

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]
type Reader = Pick<Db, 'select' | 'execute'>

export const CODE_LIMITS = {
  perDestinationHour: 3,
  perDestinationDay: 8,
  contactChangesPerDay: 5,
} as const

const HOUR = 3_600_000
const DAY = 86_400_000
const LAGOS_OFFSET = HOUR

/** Start of the Lagos calendar day holding nowMs */
export function lagosDayStart(nowMs: number): Date {
  return new Date(Math.floor((nowMs + LAGOS_OFFSET) / DAY) * DAY - LAGOS_OFFSET)
}

function lagosDayLabel(nowMs: number): string {
  return new Date(nowMs + LAGOS_OFFSET).toISOString().slice(0, 10)
}

/** What a second code request for a destination hears while the first is still being made */
export const CODE_BUSY = 'Another code for this number or email is still being prepared. Try again in a moment.'

/**
 * One code request per destination at a time, until commit; a second one
 * meanwhile is answered 429 at once instead of queueing. These routes need no
 * sign-in, and a queue would let a flood on one number park every pooled
 * connection on this lock (lib/locks.ts). The answer is the same whether or
 * not the destination has an account.
 */
export async function lockDestination(tx: Pick<Db, 'execute'>, destination: string): Promise<void> {
  await tryLockOrBusy(tx, LOCK_KEYS.codeDestinationSpace, `code:${destination}`, CODE_BUSY)
}

/** Why a code was refused, and whether the refusal is a day cap that should raise the admin alert */
export interface CodeRefusal {
  message: string
  reason: 'destination_hour' | 'destination_day' | 'ip_hour' | 'sms_day_unknown' | 'sms_day_known' | 'contact_day' | 'resend_wait' | 'resend_max'
  alert: boolean
}

function minutesUntil(fromMs: number, nowMs: number): number {
  return Math.max(1, Math.ceil((fromMs - nowMs) / 60_000))
}

function waitSentence(minutes: number): string {
  if (minutes >= 90) {
    const hours = Math.ceil(minutes / 60)
    return `Try again in ${hours} hours.`
  }
  return `Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`
}

/** Messages really sent: a reset for an identifier on no account sends nothing */
const SENT_SOMETHING = sql`not (${authChallenges.purpose} = 'reset' and ${authChallenges.userId} is null)`

/** What the SMS day caps say about one more text (smsDayDecision) */
export type SmsDay =
  | { kind: 'room' }
  /** 429, the same for every number */
  | { kind: 'refuse'; refusal: CodeRefusal }
  /** Answer as usual but send nothing: the challenge is a decoy for today (the alert is raised all the same) */
  | { kind: 'hold'; refusal: CodeRefusal }

const SMS_DAY_FULL = 'We cannot send more text messages today. Try again tomorrow, or use your email instead.'

/**
 * The SMS day caps (spec 8.1.8), decided so the answer never tells a number
 * on an account from one on none (spec 8.1.6, AUTH-5):
 *
 *   known cap reached     429 for every number, known or not
 *   unknown cap reached   a number on no account gets the usual answer and
 *                         nothing is sent ('hold'); a number on an account
 *                         still gets its code
 *
 * Without this, spending one cap (cheap for an attacker) turned the 429 into
 * an oracle: 429 meant "no account", 200 meant "a Raffle Win player". Also
 * checked on a resend.
 */
export async function smsDayDecision(db: Reader, known: boolean, nowMs: number): Promise<SmsDay> {
  const [row] = await db
    .select({
      known: sql<number>`coalesce(sum(${authChallenges.sendCount}) filter (where ${authChallenges.destinationKnown}), 0)::int`,
      unknown: sql<number>`coalesce(sum(${authChallenges.sendCount}) filter (where not ${authChallenges.destinationKnown}), 0)::int`,
    })
    .from(authChallenges)
    .where(and(eq(authChallenges.channel, 'sms'), gte(authChallenges.createdAt, lagosDayStart(nowMs)), SENT_SOMETHING))
  const knownCap = await getSetting(db, 'auth.sms_daily_cap_known')
  if ((row?.known ?? 0) >= knownCap) return { kind: 'refuse', refusal: { message: SMS_DAY_FULL, reason: 'sms_day_known', alert: true } }
  if (known) return { kind: 'room' }
  const unknownCap = await getSetting(db, 'auth.sms_daily_cap')
  if ((row?.unknown ?? 0) >= unknownCap) return { kind: 'hold', refusal: { message: SMS_DAY_FULL, reason: 'sms_day_unknown', alert: true } }
  return { kind: 'room' }
}

/**
 * Every limit a new challenge must pass except the SMS day caps
 * (smsDayDecision, which may hold a challenge rather than refuse it). Run
 * inside the transaction that inserts it, after lockDestination.
 */
export async function codeRefusal(
  tx: Tx,
  input: { destination: string; ipHash: string | null; nowMs: number },
): Promise<CodeRefusal | null> {
  const { destination, nowMs } = input
  const [dest] = await tx
    .select({
      hour: sql<number>`count(*) filter (where ${authChallenges.createdAt} >= ${new Date(nowMs - HOUR)})::int`,
      day: sql<number>`count(*)::int`,
      oldestHour: sql<Date | null>`min(${authChallenges.createdAt}) filter (where ${authChallenges.createdAt} >= ${new Date(nowMs - HOUR)})`.mapWith(authChallenges.createdAt),
      oldestDay: sql<Date | null>`min(${authChallenges.createdAt})`.mapWith(authChallenges.createdAt),
    })
    .from(authChallenges)
    .where(and(eq(authChallenges.destination, destination), gte(authChallenges.createdAt, new Date(nowMs - DAY))))
  if ((dest?.day ?? 0) >= CODE_LIMITS.perDestinationDay) {
    const oldest = dest?.oldestDay ? dest.oldestDay.getTime() : nowMs
    return { message: `Too many codes were asked for this number or email today. ${waitSentence(minutesUntil(oldest + DAY, nowMs))}`, reason: 'destination_day', alert: false }
  }
  if ((dest?.hour ?? 0) >= CODE_LIMITS.perDestinationHour) {
    const oldest = dest?.oldestHour ? dest.oldestHour.getTime() : nowMs
    return { message: `Too many codes were asked for this number or email. ${waitSentence(minutesUntil(oldest + HOUR, nowMs))}`, reason: 'destination_hour', alert: false }
  }

  if (input.ipHash) {
    const cap = await getSetting(tx, 'auth.ip_hourly_cap')
    const [ip] = await tx
      .select({ n: sql<number>`count(*)::int`, oldest: sql<Date | null>`min(${authChallenges.createdAt})`.mapWith(authChallenges.createdAt) })
      .from(authChallenges)
      .where(and(eq(authChallenges.ipHash, input.ipHash), gte(authChallenges.createdAt, new Date(nowMs - HOUR))))
    if ((ip?.n ?? 0) >= cap) {
      const oldest = ip?.oldest ? ip.oldest.getTime() : nowMs
      return { message: `Too many codes were asked for from this connection. ${waitSentence(minutesUntil(oldest + HOUR, nowMs))}`, reason: 'ip_hour', alert: false }
    }
  }

  return null
}

/** 5 contact changes a day per player (spec 8.1.8) */
export async function contactDayRefusal(db: Reader, userId: string, nowMs: number): Promise<CodeRefusal | null> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int`, oldest: sql<Date | null>`min(${authChallenges.createdAt})`.mapWith(authChallenges.createdAt) })
    .from(authChallenges)
    .where(and(eq(authChallenges.userId, userId), eq(authChallenges.purpose, 'contact'), gte(authChallenges.createdAt, new Date(nowMs - DAY))))
  if ((row?.n ?? 0) < CODE_LIMITS.contactChangesPerDay) return null
  const oldest = row?.oldest ? row.oldest.getTime() : nowMs
  return { message: `You have changed your contact details too often today. ${waitSentence(minutesUntil(oldest + DAY, nowMs))}`, reason: 'contact_day', alert: false }
}

/**
 * Turns a refusal into the 429: raises the day-cap admin alert (once per
 * Lagos day and cap, outside any transaction), records a security event, and
 * returns the error to throw.
 */
export async function refuse(ctx: AppContext, refusal: CodeRefusal, meta: RequestMeta, channel: CodeChannel): Promise<HttpError> {
  await noteRefusal(ctx, refusal, meta, channel)
  return new HttpError('RATE_LIMITED', refusal.message)
}

/** The alert and the security event of a refusal, without the 429: also used when a day cap holds a text back */
export async function noteRefusal(ctx: AppContext, refusal: CodeRefusal, meta: RequestMeta, channel: CodeChannel): Promise<void> {
  if (refusal.alert) {
    const known = refusal.reason === 'sms_day_known'
    try {
      await raiseAdminAlert(ctx.db, {
        kind: 'sms_daily_cap',
        severity: 'high',
        title: known ? 'Daily limit of sign-in texts to existing accounts reached' : 'Daily limit of sign-up texts reached',
        body: known
          ? 'No more one-time codes go by text message to numbers already on an account until tomorrow (setting auth.sms_daily_cap_known). Email codes still work.'
          : 'No more one-time codes go by text message to new numbers until tomorrow (setting auth.sms_daily_cap). Email codes still work. Raise the setting if this is real demand.',
        data: { cap: known ? 'auth.sms_daily_cap_known' : 'auth.sms_daily_cap', day: lagosDayLabel(ctx.now()) },
        dedupeKey: `sms_daily_cap:${known ? 'known' : 'unknown'}:${lagosDayLabel(ctx.now())}`,
      })
    } catch (error) {
      ctx.log.error({ err: error, reason: refusal.reason }, 'could not raise the SMS day cap alert; the request is refused anyway')
    }
  }
  await recordSecurityEvent(ctx.db, ctx.log, {
    severity: refusal.alert ? 'medium' : 'low',
    category: 'account',
    kind: `code_limit_${refusal.reason}`,
    ipHash: meta.ipHash,
    route: meta.route,
    requestId: meta.requestId,
    details: { channel },
    actionTaken: 'throttled',
  })
}
