/**
 * How a sign-in code or notice reaches a person (spec 1.3, 3.1 and 8.1.6).
 *
 *   providerReady   the channel's provider is configured (Termii for SMS,
 *                   ZeptoMail for email, read from the integrations table) and
 *                   the process has a sender for it.
 *   sendNow         one direct send through ctx.channels.sms / .email, never
 *                   the player outbox, recorded in outbound_messages with the
 *                   code digits and one-time link tokens masked. It never
 *                   throws: a failure is recorded with its ProviderError kind
 *                   and logged as kind and message only (spec 8.1.16).
 *   afterResponse   every start route sends its message after the response
 *                   has gone out, so the time a request takes says nothing
 *                   about whether the identifier has an account (spec 8.1.6).
 */
import type { OutboundPurpose } from '@raffwin/shared/messaging'
import { isDevOrTest } from '../../config'
import type { AppContext } from '../../context'
import { outboundMessages } from '../../db/schema'
import { toProviderError } from '../../lib/channels'
import { escapeHtml } from '../../lib/html'
import { maskForRecord } from '../../lib/mask'
import { getTermii, getZeptoMail } from '../integrations'

export type CodeChannel = 'sms' | 'email'

export function channelFor(kind: 'phone' | 'email'): CodeChannel {
  return kind === 'phone' ? 'sms' : 'email'
}

/**
 * True everywhere but development and test (config.ts isDevOrTest): staging
 * is a public site too, so it never answers with devCode (carry-forward 11).
 */
export function isProduction(ctx: Pick<AppContext, 'config'>): boolean {
  return !isDevOrTest(ctx.config)
}

/** True when a code sent on this channel would really be sent: a sender exists and its provider is configured */
export async function providerReady(ctx: AppContext, channel: CodeChannel): Promise<boolean> {
  if (channel === 'sms') return Boolean(ctx.channels.sms) && (await getTermii(ctx)) !== null
  return Boolean(ctx.channels.email) && (await getZeptoMail(ctx)) !== null
}

/**
 * Whether a person can get a code on this channel at all: the provider is
 * configured, or this is development or test, where an unconfigured channel
 * answers with devCode instead (spec 1.3). What GET /v1/public/config reports.
 */
export async function channelWorks(ctx: AppContext, channel: CodeChannel): Promise<boolean> {
  return !isProduction(ctx) || (await providerReady(ctx, channel))
}

export interface OutgoingMessage {
  channel: CodeChannel
  /** E.164 phone or lower-case email */
  to: string
  toName?: string | null
  /** Email only */
  subject: string
  /** Plain text: the whole SMS, and the text part of the email */
  text: string
  purpose: OutboundPurpose
  userId?: string | null
  refType?: string
  refId?: string
}

/** The email form of a plain text message: one paragraph per blank-line block, everything escaped */
function htmlOf(text: string): string {
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 16px">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('')
  return `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#140c33">${paragraphs}</body></html>`
}

/**
 * Sends one message now and records it. `live` false (the provider is not
 * configured, development or test) records the message as skipped without
 * calling anything: the code went back to the caller as devCode instead.
 * `held` 'daily_cap': an SMS day cap is spent (limits.ts smsDayDecision), so
 * nothing is sent and the record says so.
 */
export async function sendNow(ctx: AppContext, msg: OutgoingMessage, live: boolean, held: 'daily_cap' | null = null): Promise<void> {
  const record = {
    channel: msg.channel,
    purpose: msg.purpose,
    destination: msg.to,
    toName: msg.toName ?? null,
    // Subjects carry no code today; masked anyway so a future one cannot leak into the record
    subject: msg.channel === 'email' ? maskForRecord(msg.subject) : null,
    body: maskForRecord(msg.text),
    userId: msg.userId ?? null,
    refType: msg.refType ?? null,
    refId: msg.refId ?? null,
    attempts: live && !held ? 1 : 0,
  }
  const at = new Date(ctx.now())
  let outcome: Partial<typeof outboundMessages.$inferInsert>
  if (held) {
    outcome = { status: 'skipped', errorKind: 'daily_cap', error: 'Not sent: the daily limit of texts to numbers on no account was reached (setting auth.sms_daily_cap).' }
  } else if (!live) {
    outcome = { status: 'skipped', errorKind: 'not_configured', error: 'Not sent: the provider is not configured (development or test; a code went back to the caller as devCode).' }
  } else {
    try {
      if (msg.channel === 'sms') {
        const sender = ctx.channels.sms
        if (!sender) throw toProviderError(new Error('no SMS sender'), 'termii')
        const sent = await sender.send(msg.to, msg.text, { purpose: msg.purpose })
        outcome = { status: 'sent', sentAt: at, providerMessageId: sent.providerId, units: sent.units }
      } else {
        const sender = ctx.channels.email
        if (!sender) throw toProviderError(new Error('no email sender'), 'zeptomail')
        const sent = await sender.send({
          to: msg.to,
          toName: msg.toName ?? undefined,
          subject: msg.subject,
          text: msg.text,
          html: htmlOf(msg.text),
          purpose: msg.purpose,
        })
        outcome = { status: 'sent', sentAt: at, providerMessageId: sent.providerId }
      }
    } catch (error) {
      const failure = toProviderError(error, msg.channel === 'sms' ? 'termii' : 'zeptomail')
      // Kind and message only: never the request, the URL or the destination's secret
      ctx.log.warn({ channel: msg.channel, purpose: msg.purpose, kind: failure.kind, provider: failure.provider }, `sign-in message not sent: ${failure.message}`)
      outcome = { status: 'failed', errorKind: failure.kind, error: failure.message.slice(0, 500) }
    }
  }
  try {
    await ctx.db.insert(outboundMessages).values({ ...record, ...outcome, notBefore: at, createdAt: at })
  } catch (error) {
    // The message itself went (or failed) already; only the record is missing, and the log says so
    ctx.log.error({ err: error, channel: msg.channel, purpose: msg.purpose, status: outcome.status }, 'could not record a sign-in message in outbound_messages')
  }
}

const pending = new Set<Promise<void>>()

/**
 * Runs `task` once the current response has been written (the next turn of
 * the event loop). A failure is logged with `label`; nothing waits for it.
 */
export function afterResponse(ctx: AppContext, label: string, task: () => Promise<void>): void {
  const run = new Promise<void>((resolve) => setImmediate(resolve))
    .then(task)
    .catch((error: unknown) => ctx.log.error({ err: error, label }, 'a message sent after the response failed; the request itself stands'))
    .finally(() => pending.delete(run))
  pending.add(run)
}

/** Tests: waits until every message queued by afterResponse has been sent and recorded */
export async function deliveriesSettled(): Promise<void> {
  while (pending.size > 0) await Promise.allSettled([...pending])
}
