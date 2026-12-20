/**
 * Email through ZeptoMail (spec 3.2 and 8.3.4). server.ts puts
 * zeptoMailSender(ctx) on ctx.channels.email.
 *
 * The sender reads getZeptoMail(ctx) on every send (cached 30 s in
 * services/integrations.ts), calls POST https://{host}/v1.1/email with a 15 s
 * timeout and no redirects, records the outcome with recordProviderOutcome,
 * and rejects only with a ProviderError (see providers/termii.ts for the kinds).
 * The host must be one of ZEPTOMAIL_HOSTS: the token is sent to it.
 *
 * Request: { from: { address, name }, to: [{ email_address: { address, name } }],
 *            subject, htmlbody, textbody, reply_to?: [{ address, name }] }
 * with the header Authorization: Zoho-enczapikey <token>.
 */
import { normalizeEmail } from '@raffwin/shared'
import { ZEPTOMAIL_HOSTS, ZEPTOMAIL_TOKEN_PREFIX } from '@raffwin/shared/messaging'
import type { AppContext, EmailMessage, EmailSender } from '../context'
import { ProviderError, toProviderError } from '../lib/channels'
import { getZeptoMail, recordProviderOutcome, type ZeptoMailSettings } from '../services/integrations'
import { kindForStatus, providerFetch, providerMessage, PROVIDER_TIMEOUT_MS } from '../services/messaging/provider-http'

/** For tests only: the scheme and host to call instead of https://{host} (a local stub) */
export interface ZeptoMailOptions {
  origin?: string
  timeoutMs?: number
}

function endpoint(settings: Pick<ZeptoMailSettings, 'host'>, opts: ZeptoMailOptions): string {
  if (opts.origin) return `${opts.origin.replace(/\/+$/, '')}/v1.1/email`
  if (!(ZEPTOMAIL_HOSTS as readonly string[]).includes(settings.host)) {
    throw new ProviderError('not_configured', 'The saved ZeptoMail host is not one of the ZeptoMail data centres. Save it again in Settings > Integrations.', {
      provider: 'zeptomail',
    })
  }
  return `https://${settings.host}/v1.1/email`
}

interface ZeptoError {
  error?: { code?: unknown; message?: unknown; details?: { code?: unknown; message?: unknown; target?: unknown }[] }
  message?: unknown
}

const BAD_ADDRESS_TARGET = /^(to|email_address|address|cc|bcc)$/i
const BAD_ADDRESS_TEXT = /(invalid|bad|malformed).{0,30}(address|recipient|email)|(address|recipient).{0,30}(invalid|not valid|does not exist)/i
/**
 * The account has no email credit left. ZeptoMail answers 429 with
 * {"error":{"code":"TM_5001","message":"Resource Limit Exhausted.","details":[{"code":"LE_102","message":"Credit exhausted"}]}}
 * (seen on live 20 Dec 2026). Waiting does not help: only buying credit does.
 */
const CREDIT_TEXT = /credit|limit exhausted/i

function failure(status: number, body: unknown, retryAfterMs: number | null): ProviderError {
  const e = (body ?? {}) as ZeptoError
  const detail = e.error?.details?.[0]
  const said = providerMessage(detail?.message ?? e.error?.message ?? e.message, `ZeptoMail answered ${status}.`)
  const codes = [e.error?.code, detail?.code].filter((c): c is string => typeof c === 'string')
  if (codes.some((c) => /^LE_/i.test(c)) || CREDIT_TEXT.test(said) || CREDIT_TEXT.test(providerMessage(e.error?.message, ''))) {
    return new ProviderError(
      'rejected',
      `ZeptoMail has no email credit left on its account (${status}: ${said}). Buy email credits in the ZeptoMail dashboard, then press Send test.`,
      { provider: 'zeptomail', status },
    )
  }
  const shared = kindForStatus(status)
  if (shared === 'rate_limited') return new ProviderError('rate_limited', `ZeptoMail asked us to slow down (${status}): ${said}`, { provider: 'zeptomail', status, retryAfterMs })
  if (shared === 'unreachable') return new ProviderError('unreachable', `ZeptoMail had a problem (${status}).`, { provider: 'zeptomail', status })
  if (shared === 'rejected') return new ProviderError('rejected', `ZeptoMail refused the Send Mail token (${status}): ${said}`, { provider: 'zeptomail', status })
  const target = typeof detail?.target === 'string' ? detail.target : ''
  if (BAD_ADDRESS_TARGET.test(target) || BAD_ADDRESS_TEXT.test(said)) {
    return new ProviderError('bad_destination', `ZeptoMail cannot deliver to this address: ${said}`, { provider: 'zeptomail', status })
  }
  return new ProviderError('rejected', `ZeptoMail refused the email (${status}): ${said}`, { provider: 'zeptomail', status })
}

export async function zeptoMailSend(settings: ZeptoMailSettings, msg: EmailMessage, opts: ZeptoMailOptions = {}): Promise<{ providerId: string | null }> {
  const to = normalizeEmail(msg.to)
  if (!to) throw new ProviderError('bad_destination', 'That is not an email address.', { provider: 'zeptomail' })
  const url = endpoint(settings, opts)
  // Stored without the prefix; a value saved before that rule is accepted too
  const token = settings.token.startsWith(ZEPTOMAIL_TOKEN_PREFIX) ? settings.token.slice(ZEPTOMAIL_TOKEN_PREFIX.length) : settings.token
  const res = await providerFetch(
    'zeptomail',
    url,
    {
      method: 'POST',
      headers: { authorization: `${ZEPTOMAIL_TOKEN_PREFIX}${token}` },
      body: {
        from: { address: settings.fromAddress, name: settings.fromName },
        to: [{ email_address: { address: to, ...(msg.toName ? { name: msg.toName.slice(0, 100) } : {}) } }],
        subject: msg.subject,
        htmlbody: msg.html,
        textbody: msg.text,
        ...(settings.replyTo ? { reply_to: [{ address: settings.replyTo, name: settings.fromName }] } : {}),
      },
    },
    opts.timeoutMs ?? PROVIDER_TIMEOUT_MS,
  )
  if (res.status < 200 || res.status >= 300) throw failure(res.status, res.body, res.retryAfterMs)
  const body = (res.body ?? {}) as { request_id?: unknown; data?: { message_id?: unknown }[] }
  const id = body.request_id ?? body.data?.[0]?.message_id
  return { providerId: typeof id === 'string' && id ? id.slice(0, 100) : null }
}

/** The EmailSender for ctx.channels.email: settings read per send, outcome recorded */
export function zeptoMailSender(ctx: AppContext, opts: ZeptoMailOptions = {}): EmailSender {
  return {
    async send(msg) {
      const settings = await getZeptoMail(ctx)
      if (!settings) throw new ProviderError('not_configured', 'Email is not set up on this server.', { provider: 'zeptomail' })
      try {
        const result = await zeptoMailSend(settings, msg, opts)
        await recordProviderOutcome(ctx, 'zeptomail', { ok: true })
        return result
      } catch (error) {
        const e = toProviderError(error, 'zeptomail')
        if (e.kind !== 'bad_destination') await recordProviderOutcome(ctx, 'zeptomail', { ok: false, kind: e.kind, message: e.message })
        ctx.log.warn({ provider: 'zeptomail', kind: e.kind, message: e.message }, 'zeptomail send failed')
        throw e
      }
    },
  }
}
