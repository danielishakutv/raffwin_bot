/**
 * The sender for everything that is not a Telegram outbox row (spec 3.1, 3.3
 * and 3.7). services/worker.ts runs sendOutboundOnce every 1.5 s under the
 * advisory lock LOCK_KEYS.outboundSender, so one process sends at a time;
 * tests call it directly. One pass:
 *
 *   1. queues the deliveries of new admin alerts (queueAlertDeliveries), so an
 *      alert raised in one pass goes out in the next
 *   2. takes back rows a sender claimed and never finished (5 minutes)
 *   3. sends SMS and email side by side, each at its own pace (SMS 5 a second,
 *      email 10 a second) with its own pause key: player outbox rows of that
 *      channel first (personal before broadcasts), then due outbound_messages
 *   4. sends due outbound_messages on Telegram (admin alerts to admins with no
 *      email), respecting the bot's 429 pause like the player outbox
 *
 * Each failure is classified (ProviderError kind):
 *   bad_destination, rejected   failed, never retried
 *   not_configured              skipped: the channel is not set up here
 *   rate_limited, unreachable   pending again after 1, 5, 30, 30 minutes; failed
 *                               on the 5th attempt. rate_limited also pauses the
 *                               channel and ends its pass.
 *   unreachable, outcome unknown  (a timeout or cut connection after the request
 *                               went out) retried once, only after a first
 *                               attempt; otherwise failed with "may have been
 *                               delivered". Termii and ZeptoMail take no
 *                               idempotency key, so each resend after such an
 *                               answer may be another paid copy: at most one.
 */
import { and, asc, eq, inArray, lt, lte, sql } from 'drizzle-orm'
import { isMarketing } from '@raffwin/shared/messaging'
import type { AppContext } from '../../context'
import type { Db } from '../../db/client'
import { notifications, outboundMessages, settings, users, type NotificationRow, type OutboundMessageRow } from '../../db/schema'
import { isRetryable, ProviderError, toProviderError } from '../../lib/channels'
import { queueAlertDeliveries } from '../admin-alerts'
import { afterQuietHours, engagementSettings, inQuietHours, type EngagementSettings } from '../engagement'
import { BACKOFF_MINUTES, KIND_RANK, MAX_ATTEMPTS, OPT_OUT_KINDS, OUTBOX_PAUSE_KEY, STALE_CLAIM_MS, kindRank } from '../notify'
import { plainEmail, renderEmail, renderSms } from './render'
import { unsubscribeUrl } from './unsubscribe'

export type OutboundCounts = Record<string, number>

/** The counts every pass reports, always present */
type PassCounts = OutboundCounts & { sent: number; failed: number; retried: number; skipped: number }

type PacedChannel = 'sms' | 'email'

/** Per-channel pace and batch: a pass is about 1.5 s apart, so a batch takes about as long as the gap allows */
export const CHANNEL_PACE: Record<PacedChannel, { gapMs: number; max: number }> = {
  // 5 a second
  sms: { gapMs: 200, max: 8 },
  // 10 a second
  email: { gapMs: 100, max: 15 },
}

/** A rate_limited answer without a Retry-After waits this long */
const DEFAULT_RATE_PAUSE_MS = 5_000

/** Each channel pauses on its own: a Termii 429 never delays email or Telegram */
export const CHANNEL_PAUSE_KEYS: Record<PacedChannel, string> = {
  sms: 'outbox.paused_until.sms',
  email: 'outbox.paused_until.email',
}

export interface OutboundOptions {
  /** Overrides CHANNEL_PACE gaps (tests pass 0) */
  gapMs?: number
  max?: number
}

async function pausedUntil(db: Pick<Db, 'select'>, key: string): Promise<number> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, key))
  const v = (row?.value as { v?: unknown } | undefined)?.v
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

async function pause(db: Pick<Db, 'insert'>, key: string, untilMs: number): Promise<void> {
  const value = { v: untilMs }
  await db
    .insert(settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: sql`now()` } })
}

function emptyCounts(): PassCounts {
  return { sent: 0, failed: 0, retried: 0, skipped: 0, alerts: 0, alertMessages: 0 }
}

function add(into: OutboundCounts, from: OutboundCounts): void {
  for (const [k, v] of Object.entries(from)) into[k] = (into[k] ?? 0) + v
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** What happens to a row after a failed send: its new state, and whether the channel should stop this pass */
function afterFailure(e: ProviderError, attempts: number, nowMs: number): { set: Record<string, unknown>; outcome: 'failed' | 'retried' | 'skipped' } {
  const base = { error: e.message.slice(0, 500), lockedAt: null }
  if (e.kind === 'not_configured') return { set: { ...base, status: 'skipped' }, outcome: 'skipped' }
  if (e.outcomeUnknown && attempts >= 2) {
    const error = `${e.message} The provider may have delivered it, so it was not sent again.`.slice(0, 500)
    return { set: { ...base, error, status: 'failed' }, outcome: 'failed' }
  }
  if (!isRetryable(e.kind) || attempts >= MAX_ATTEMPTS) return { set: { ...base, status: 'failed' }, outcome: 'failed' }
  const waitMin = BACKOFF_MINUTES[Math.min(attempts, BACKOFF_MINUTES.length) - 1] ?? 30
  const waitMs = Math.max(waitMin * 60_000, e.kind === 'rate_limited' ? (e.retryAfterMs ?? 0) : 0)
  return { set: { ...base, status: 'pending', notBefore: new Date(nowMs + waitMs) }, outcome: 'retried' }
}

/* Player outbox rows: sms and email --------------------------------------------- */

async function sendPlayerRows(ctx: AppContext, channel: PacedChannel, opts: OutboundOptions, state: { pausedAt: number | null }): Promise<OutboundCounts> {
  const counts = emptyCounts()
  const sender = channel === 'sms' ? ctx.channels.sms : ctx.channels.email
  const pace = CHANNEL_PACE[channel]
  const max = opts.max ?? pace.max
  const gapMs = opts.gapMs ?? pace.gapMs
  const now = () => new Date(ctx.now())
  const dueBy = () => sql`greatest(now(), ${now()})`

  const dueIds = ctx.db
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(eq(notifications.channel, channel), eq(notifications.status, 'pending'), lte(notifications.notBefore, dueBy())))
    .orderBy(KIND_RANK, asc(notifications.notBefore))
    .limit(max)
    .for('update', { skipLocked: true })
  const claimed = await ctx.db
    .update(notifications)
    .set({ status: 'sending', lockedAt: now(), attempts: sql`${notifications.attempts} + 1` })
    .where(inArray(notifications.id, dueIds))
    .returning()
  if (claimed.length === 0) return counts
  claimed.sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || a.notBefore.getTime() - b.notBefore.getTime())

  const people = await ctx.db
    .select({
      id: users.id,
      status: users.status,
      email: users.email,
      phone: users.phone,
      contactEmail: users.contactEmail,
      remindersOptOutAt: users.remindersOptOutAt,
      fullName: users.fullName,
    })
    .from(users)
    .where(inArray(users.id, [...new Set(claimed.map((n) => n.userId))]))
  const byId = new Map(people.map((p) => [p.id, p]))
  const finish = (id: string, set: Partial<typeof notifications.$inferInsert>) =>
    ctx.db.update(notifications).set({ lockedAt: null, ...set }).where(eq(notifications.id, id))
  let quiet: EngagementSettings | null = null
  let sentOne = false

  for (let i = 0; i < claimed.length; i++) {
    const n = claimed[i]!
    const who = byId.get(n.userId)
    const current = channel === 'sms' ? who?.phone : who?.email
    const marketing = isMarketing(n.kind, n.broadcastId !== null) || (channel === 'email' && n.kind === 'announcement' && n.broadcastId !== null)
    const skipReason = !who
      ? 'no account'
      : who.status !== 'active'
        ? 'suspended'
        : !sender
          ? 'not configured'
          : !n.destination || !current || current.toLowerCase() !== n.destination.toLowerCase()
            ? // The phone or email changed since it was queued: never send to an address the player gave up
              'contact changed'
            : who.remindersOptOutAt && OPT_OUT_KINDS.has(n.kind)
              ? 'opted out'
              : channel === 'email' && marketing && !who.contactEmail
                ? 'unsubscribed'
                : null
    if (skipReason) {
      await finish(n.id, { status: 'skipped', error: skipReason })
      counts.skipped += 1
      continue
    }
    if (OPT_OUT_KINDS.has(n.kind)) {
      quiet ??= await engagementSettings(ctx.db)
      if (inQuietHours(ctx.now(), quiet.quietStartHour, quiet.quietEndHour)) {
        await finish(n.id, { status: 'pending', notBefore: new Date(afterQuietHours(ctx.now(), quiet)), attempts: Math.max(n.attempts - 1, 0) })
        counts.retried += 1
        continue
      }
    }

    if (sentOne && gapMs > 0) await sleep(gapMs)
    sentOne = true
    try {
      const input = { title: n.title, html: n.text, buttons: n.buttons, link: n.link }
      if (channel === 'sms') {
        const r = await ctx.channels.sms!.send(n.destination!, renderSms(input, { appUrl: ctx.config.PUBLIC_APP_URL }).text, { purpose: n.kind })
        await finish(n.id, { status: 'sent', sentAt: now(), providerMessageId: r.providerId, units: r.units, error: null })
      } else {
        const unsub = marketing ? unsubscribeUrl(ctx.config, n.userId) : null
        const mail = renderEmail({ ...input, subject: n.title }, { appUrl: ctx.config.PUBLIC_APP_URL, unsubscribeUrl: unsub })
        const r = await ctx.channels.email!.send({
          to: n.destination!,
          toName: who!.fullName ?? undefined,
          subject: mail.subject,
          text: mail.text,
          html: mail.html,
          purpose: n.kind,
        })
        await finish(n.id, { status: 'sent', sentAt: now(), providerMessageId: r.providerId, error: null })
      }
      counts.sent += 1
    } catch (error) {
      const e = toProviderError(error, channel === 'sms' ? 'termii' : 'zeptomail')
      const next = afterFailure(e, n.attempts, ctx.now())
      await finish(n.id, next.set as Partial<typeof notifications.$inferInsert>)
      counts[next.outcome] = (counts[next.outcome] ?? 0) + 1
      ctx.log.warn({ notificationId: n.id, channel, kind: e.kind, error: e.message, attempts: n.attempts }, `outbox ${channel}: send failed`)
      if (e.kind === 'rate_limited') {
        // The provider limits the whole account: the rest of this pass waits, uncounted, and so do later passes
        const untilMs = ctx.now() + (e.retryAfterMs ?? DEFAULT_RATE_PAUSE_MS)
        await pause(ctx.db, CHANNEL_PAUSE_KEYS[channel], untilMs)
        state.pausedAt = untilMs
        const rest = claimed.slice(i + 1).map((r) => r.id)
        if (rest.length) {
          await ctx.db
            .update(notifications)
            .set({ status: 'pending', lockedAt: null, notBefore: new Date(untilMs), attempts: sql`greatest(${notifications.attempts} - 1, 0)` })
            .where(and(inArray(notifications.id, rest), eq(notifications.status, 'sending')))
          counts.retried += rest.length
        }
        break
      }
    }
  }
  return counts
}

/* outbound_messages: admin alerts and other queued sends -------------------------- */

async function claimOutbound(ctx: AppContext, channel: OutboundMessageRow['channel'], max: number): Promise<OutboundMessageRow[]> {
  const now = new Date(ctx.now())
  const dueIds = ctx.db
    .select({ id: outboundMessages.id })
    .from(outboundMessages)
    .where(and(eq(outboundMessages.channel, channel), eq(outboundMessages.status, 'pending'), lte(outboundMessages.notBefore, sql`greatest(now(), ${now})`)))
    .orderBy(asc(outboundMessages.notBefore))
    .limit(max)
    .for('update', { skipLocked: true })
  return ctx.db
    .update(outboundMessages)
    .set({ status: 'sending', lockedAt: now, attempts: sql`${outboundMessages.attempts} + 1` })
    .where(inArray(outboundMessages.id, dueIds))
    .returning()
}

async function sendOutboundRows(
  ctx: AppContext,
  channel: OutboundMessageRow['channel'],
  max: number,
  gapMs: number,
  onRateLimit: (untilMs: number) => Promise<void>,
): Promise<OutboundCounts> {
  const counts = emptyCounts()
  const rows = await claimOutbound(ctx, channel, max)
  const finish = (id: string, set: Partial<typeof outboundMessages.$inferInsert>) =>
    ctx.db.update(outboundMessages).set({ lockedAt: null, ...set }).where(eq(outboundMessages.id, id))
  let sentOne = false
  for (let i = 0; i < rows.length; i++) {
    const m = rows[i]!
    if (sentOne && gapMs > 0) await sleep(gapMs)
    sentOne = true
    try {
      let providerId: string | null = null
      let units: number | null = null
      if (channel === 'sms') {
        const sms = ctx.channels.sms
        if (!sms) throw new ProviderError('not_configured', 'Text messages are not set up on this server.', { provider: 'termii' })
        const r = await sms.send(m.destination, m.body, { purpose: m.purpose })
        providerId = r.providerId
        units = r.units
      } else if (channel === 'email') {
        const email = ctx.channels.email
        if (!email) throw new ProviderError('not_configured', 'Email is not set up on this server.', { provider: 'zeptomail' })
        const link = typeof m.meta.link === 'string' ? m.meta.link : null
        const label = typeof m.meta.linkLabel === 'string' ? m.meta.linkLabel : 'Open'
        const mail = plainEmail(m.subject ?? 'Raffle Win', m.body, { appUrl: ctx.config.PUBLIC_APP_URL, button: link ? { label, url: link } : null })
        const r = await email.send({ to: m.destination, toName: m.toName ?? undefined, subject: mail.subject, text: mail.text, html: mail.html, purpose: m.purpose })
        providerId = r.providerId
      } else {
        const send = ctx.channels.telegram
        if (!send) {
          // No bot on this server (or no longer): the alert is on the Overview; nothing to send it with
          await finish(m.id, { status: 'skipped', error: 'no bot', errorKind: 'not_configured' })
          counts.skipped += 1
          continue
        }
        const r = await send(Number(m.destination), m.body)
        providerId = r ? String(r.messageId) : null
      }
      await finish(m.id, { status: 'sent', sentAt: new Date(ctx.now()), providerMessageId: providerId, units, error: null, errorKind: null })
      counts.sent += 1
    } catch (error) {
      // A Telegram error is grammY-shaped, not a ProviderError: 429 is still a slow-down
      const tg = error as { error_code?: unknown; parameters?: { retry_after?: unknown } }
      const e =
        channel === 'telegram' && tg?.error_code === 429
          ? new ProviderError('rate_limited', 'Telegram asked the bot to slow down.', {
              provider: 'telegram',
              retryAfterMs: Number(tg.parameters?.retry_after) > 0 ? Number(tg.parameters?.retry_after) * 1000 : null,
            })
          : toProviderError(error, channel === 'sms' ? 'termii' : channel === 'email' ? 'zeptomail' : 'telegram')
      const next = afterFailure(e, m.attempts, ctx.now())
      await finish(m.id, { ...(next.set as Partial<typeof outboundMessages.$inferInsert>), errorKind: e.kind })
      counts[next.outcome] = (counts[next.outcome] ?? 0) + 1
      ctx.log.warn({ outboundId: m.id, channel, kind: e.kind, error: e.message, attempts: m.attempts }, `outbound ${channel}: send failed`)
      if (e.kind === 'rate_limited') {
        const untilMs = ctx.now() + (e.retryAfterMs ?? DEFAULT_RATE_PAUSE_MS)
        await onRateLimit(untilMs)
        const rest = rows.slice(i + 1).map((r) => r.id)
        if (rest.length) {
          await ctx.db
            .update(outboundMessages)
            .set({ status: 'pending', lockedAt: null, notBefore: new Date(untilMs), attempts: sql`greatest(${outboundMessages.attempts} - 1, 0)` })
            .where(and(inArray(outboundMessages.id, rest), eq(outboundMessages.status, 'sending')))
          counts.retried += rest.length
        }
        break
      }
    }
  }
  return counts
}

/** One paced channel: player rows first, then queued outbound messages, all under that channel's pause */
async function runChannel(ctx: AppContext, channel: PacedChannel, opts: OutboundOptions): Promise<OutboundCounts> {
  const counts = emptyCounts()
  if (ctx.now() < (await pausedUntil(ctx.db, CHANNEL_PAUSE_KEYS[channel]))) return counts
  const state = { pausedAt: null as number | null }
  add(counts, await sendPlayerRows(ctx, channel, opts, state))
  if (state.pausedAt !== null) return counts
  const pace = CHANNEL_PACE[channel]
  add(
    counts,
    await sendOutboundRows(ctx, channel, opts.max ?? pace.max, opts.gapMs ?? pace.gapMs, (untilMs) => pause(ctx.db, CHANNEL_PAUSE_KEYS[channel], untilMs)),
  )
  return counts
}

/** Rows claimed more than STALE_CLAIM_MS ago by a sender that died: pending again */
async function reclaim(ctx: AppContext): Promise<number> {
  const stale = new Date(ctx.now() - STALE_CLAIM_MS)
  const a = await ctx.db
    .update(notifications)
    .set({ status: 'pending', lockedAt: null })
    .where(and(inArray(notifications.channel, ['sms', 'email']), eq(notifications.status, 'sending'), lt(notifications.lockedAt, stale)))
    .returning({ id: notifications.id })
  const b = await ctx.db
    .update(outboundMessages)
    .set({ status: 'pending', lockedAt: null })
    .where(and(eq(outboundMessages.status, 'sending'), lt(outboundMessages.lockedAt, stale)))
    .returning({ id: outboundMessages.id })
  const n = a.length + b.length
  if (n) ctx.log.warn({ count: n }, 'outbound: took back messages a sender claimed and never finished')
  return n
}

export async function sendOutboundOnce(ctx: AppContext, opts: OutboundOptions = {}): Promise<OutboundCounts> {
  const counts = emptyCounts()
  try {
    const queued = await queueAlertDeliveries(ctx)
    counts.alerts = queued.alerts
    counts.alertMessages = queued.messages
  } catch (error) {
    // The sends below still go; the alerts are queued on the next pass
    ctx.log.error({ err: error }, 'outbound: could not queue admin alert deliveries')
  }
  counts.reclaimed = await reclaim(ctx)

  // SMS and email side by side: a slow provider never holds the other back
  const results = await Promise.allSettled([runChannel(ctx, 'sms', opts), runChannel(ctx, 'email', opts)])
  for (const [i, r] of results.entries()) {
    if (r.status === 'fulfilled') add(counts, r.value)
    else ctx.log.error({ err: r.reason, channel: i === 0 ? 'sms' : 'email' }, 'outbound: a channel pass failed; the next pass tries again')
  }

  // Telegram (admin alerts to admins with no email): the bot's own 429 pause applies
  if (ctx.now() >= (await pausedUntil(ctx.db, OUTBOX_PAUSE_KEY))) {
    add(
      counts,
      await sendOutboundRows(ctx, 'telegram', opts.max ?? 25, opts.gapMs ?? 40, (untilMs) => pause(ctx.db, OUTBOX_PAUSE_KEY, untilMs)),
    )
  }
  return counts
}

/** For callers that want one row's rendering in tests or the admin: the SMS a notification becomes */
export function smsOf(ctx: Pick<AppContext, 'config'>, n: Pick<NotificationRow, 'title' | 'text' | 'buttons' | 'link'>): string {
  return renderSms({ title: n.title, html: n.text, buttons: n.buttons, link: n.link }, { appUrl: ctx.config.PUBLIC_APP_URL }).text
}
