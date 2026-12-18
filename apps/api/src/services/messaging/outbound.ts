/**
 * Sends outside the player outbox (spec 3.1): a message that must go now and
 * whose outcome the caller needs (an integration's "Send test", a broadcast
 * test), recorded in outbound_messages with the code digits and one-time
 * link tokens masked (spec 8.1.16). Queued sends (admin alerts) are written
 * 'pending' elsewhere and sent by outbound-loop.ts.
 */
import type { OutboundPurpose } from '@raffwin/shared/messaging'
import type { AppContext } from '../../context'
import { outboundMessages, type OutboundChannel } from '../../db/schema'
import { ProviderError, toProviderError } from '../../lib/channels'
import { maskForRecord } from '../../lib/mask'
import { plainEmail, type EmailRendering } from './render'

export interface DirectMessage {
  channel: OutboundChannel
  purpose: OutboundPurpose
  /** E.164 phone, email address, or a Telegram id as text */
  destination: string
  toName?: string | null
  /** Plain text: the SMS, the Telegram message, the email's text part */
  body: string
  /** Email only */
  subject?: string | null
  /** Email only: the rendered email, when the caller made it (else plainEmail of the body) */
  email?: EmailRendering
  userId?: string | null
  adminId?: string | null
  refType?: string | null
  refId?: string | null
}

export type DirectResult =
  | { ok: true; id: string; providerId: string | null; units: number | null }
  | { ok: false; id: string; error: ProviderError }

/** Sends now and records the attempt. Never throws for a provider failure: the result says what happened. */
export async function sendDirect(ctx: AppContext, msg: DirectMessage): Promise<DirectResult> {
  let providerId: string | null = null
  let units: number | null = null
  let failure: ProviderError | null = null
  const subject = msg.subject ?? null
  try {
    switch (msg.channel) {
      case 'sms': {
        const sms = ctx.channels.sms
        if (!sms) throw new ProviderError('not_configured', 'Text messages are not set up on this server.', { provider: 'termii' })
        const r = await sms.send(msg.destination, msg.body, { purpose: msg.purpose })
        providerId = r.providerId
        units = r.units
        break
      }
      case 'email': {
        const email = ctx.channels.email
        if (!email) throw new ProviderError('not_configured', 'Email is not set up on this server.', { provider: 'zeptomail' })
        const rendered = msg.email ?? plainEmail(subject ?? 'Raffle Win', msg.body, { appUrl: ctx.config.PUBLIC_APP_URL })
        const r = await email.send({
          to: msg.destination,
          toName: msg.toName ?? undefined,
          subject: rendered.subject,
          text: rendered.text,
          html: rendered.html,
          purpose: msg.purpose,
        })
        providerId = r.providerId
        break
      }
      case 'telegram': {
        const send = ctx.channels.telegram
        if (!send) throw new ProviderError('not_configured', 'This server has no Telegram bot.', { provider: 'telegram' })
        const r = await send(Number(msg.destination), msg.body)
        providerId = r ? String(r.messageId) : null
        break
      }
    }
  } catch (error) {
    failure = toProviderError(error, msg.channel === 'sms' ? 'termii' : msg.channel === 'email' ? 'zeptomail' : 'telegram')
  }
  const now = new Date(ctx.now())
  const [row] = await ctx.db
    .insert(outboundMessages)
    .values({
      channel: msg.channel,
      purpose: msg.purpose,
      destination: msg.destination,
      toName: msg.toName ?? null,
      subject: subject ? maskForRecord(subject) : null,
      body: maskForRecord(msg.body),
      status: failure ? 'failed' : 'sent',
      attempts: 1,
      sentAt: failure ? null : now,
      providerMessageId: providerId,
      units,
      errorKind: failure?.kind ?? null,
      error: failure ? failure.message.slice(0, 500) : null,
      userId: msg.userId ?? null,
      adminId: msg.adminId ?? null,
      refType: msg.refType ?? null,
      refId: msg.refId ?? null,
    })
    .returning({ id: outboundMessages.id })
  if (!row) throw new Error('outbound_messages insert returned no row')
  return failure ? { ok: false, id: row.id, error: failure } : { ok: true, id: row.id, providerId, units }
}
