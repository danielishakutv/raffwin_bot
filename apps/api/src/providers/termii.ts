/**
 * Text messages through Termii (spec 3.2 and 8.3.4). server.ts puts
 * termiiSender(ctx) on ctx.channels.sms.
 *
 * The sender reads getTermii(ctx) on every send (cached 30 s in
 * services/integrations.ts, so a key saved in the admin works without a
 * restart), calls POST {baseUrl}/api/sms/send with a 15 s timeout and no
 * redirects, records the outcome with recordProviderOutcome, and rejects only
 * with a ProviderError:
 *   not_configured   no key, switched off, or a saved address that is not termii.com
 *   bad_destination  not a Nigerian mobile number, or Termii says the number is wrong
 *   rejected         Termii refused the request (wrong key, sender id not approved, no balance)
 *   rate_limited     429
 *   unreachable      timeout, network, 5xx
 *
 * Request (Termii's documented shape):
 *   { api_key, to: "234XXXXXXXXXX" (no plus), from: senderId, sms, type: "plain", channel }
 */
import { normalizeNigerianPhone } from '@raffwin/shared'
import { isTermiiBaseUrl, smsInfo } from '@raffwin/shared/messaging'
import type { AppContext, SmsSender } from '../context'
import { ProviderError, toProviderError } from '../lib/channels'
import { getTermii, recordProviderOutcome, type TermiiSettings } from '../services/integrations'
import { kindForStatus, providerFetch, providerMessage, PROVIDER_TIMEOUT_MS } from '../services/messaging/provider-http'

/** For tests only: where the calls go instead of the saved termii.com address (a local stub) */
export interface TermiiOptions {
  endpoint?: (path: string) => string
  timeoutMs?: number
}

/** A Nigerian mobile number as Termii takes it: 234 and ten digits, no plus */
export function termiiNumber(to: string): string | null {
  // Only a number already stored in E.164 (+234...) or 234...: a send never guesses at a local form
  if (!/^\+?234\d{10}$/.test(to.trim())) return null
  const e164 = normalizeNigerianPhone(to)
  return e164 ? e164.slice(1) : null
}

/** The call's address. Only a https termii.com base is ever used, so the key never goes anywhere else. */
function endpoint(settings: Pick<TermiiSettings, 'baseUrl'>, path: string, opts: TermiiOptions): string {
  if (opts.endpoint) return opts.endpoint(path)
  if (!isTermiiBaseUrl(settings.baseUrl)) {
    throw new ProviderError('not_configured', 'The saved Termii address is not a https termii.com address. Save it again in Settings > Integrations.', { provider: 'termii' })
  }
  return `${settings.baseUrl.replace(/\/+$/, '')}${path}`
}

const BAD_NUMBER = /(phone|number|recipient|destination|\bto\b|msisdn|dnd)/i

function failure(status: number, body: unknown, retryAfterMs: number | null): ProviderError {
  const said = providerMessage((body as { message?: unknown } | null)?.message, `Termii answered ${status}.`)
  const shared = kindForStatus(status)
  if (shared === 'rate_limited') return new ProviderError('rate_limited', 'Termii asked us to slow down.', { provider: 'termii', status, retryAfterMs })
  if (shared === 'unreachable') return new ProviderError('unreachable', `Termii had a problem (${status}).`, { provider: 'termii', status })
  if (shared === 'rejected') return new ProviderError('rejected', `Termii refused the API key (${status}): ${said}`, { provider: 'termii', status })
  if ((status === 400 || status === 404 || status === 422) && BAD_NUMBER.test(said)) {
    return new ProviderError('bad_destination', `Termii cannot deliver to this number: ${said}`, { provider: 'termii', status })
  }
  return new ProviderError('rejected', `Termii refused the message (${status}): ${said}`, { provider: 'termii', status })
}

/** Sends one text. Units are counted the way the network does (smsInfo), since Termii does not report them. */
export async function termiiSend(
  settings: TermiiSettings,
  to: string,
  text: string,
  opts: TermiiOptions = {},
): Promise<{ providerId: string | null; units: number }> {
  const number = termiiNumber(to)
  if (!number) throw new ProviderError('bad_destination', 'That is not a Nigerian mobile number.', { provider: 'termii' })
  const url = endpoint(settings, '/api/sms/send', opts)
  const res = await providerFetch(
    'termii',
    url,
    {
      method: 'POST',
      body: { api_key: settings.apiKey, to: number, from: settings.senderId, sms: text, type: 'plain', channel: settings.channel },
    },
    opts.timeoutMs ?? PROVIDER_TIMEOUT_MS,
  )
  if (res.status < 200 || res.status >= 300) throw failure(res.status, res.body, res.retryAfterMs)
  const body = (res.body ?? {}) as { message_id?: unknown; messageId?: unknown; code?: unknown; message?: unknown }
  const id = body.message_id ?? body.messageId
  // A 200 without a message id is Termii saying no in its own words (an unapproved sender id, no balance)
  if (id === undefined || id === null || id === '') {
    throw new ProviderError('rejected', `Termii did not accept the message: ${providerMessage(body.message, 'no message id came back')}`, { provider: 'termii', status: res.status })
  }
  return { providerId: String(id).slice(0, 100), units: Math.max(1, smsInfo(text).pages) }
}

/** The balance, for the admin's test button: GET {baseUrl}/api/get-balance?api_key= */
export async function termiiBalance(settings: TermiiSettings, opts: TermiiOptions = {}): Promise<{ balance: number | null; currency: string | null }> {
  const url = `${endpoint(settings, '/api/get-balance', opts)}?api_key=${encodeURIComponent(settings.apiKey)}`
  const res = await providerFetch('termii', url, { method: 'GET' }, opts.timeoutMs ?? PROVIDER_TIMEOUT_MS)
  if (res.status < 200 || res.status >= 300) throw failure(res.status, res.body, res.retryAfterMs)
  const body = (res.body ?? {}) as { balance?: unknown; currency?: unknown }
  const balance = Number(body.balance)
  return { balance: Number.isFinite(balance) ? balance : null, currency: typeof body.currency === 'string' ? body.currency.slice(0, 10) : null }
}

/**
 * The SmsSender for ctx.channels.sms. Settings are read per send; the outcome
 * is recorded on the integrations row (5 failures in a row raise an alert).
 */
export function termiiSender(ctx: AppContext, opts: TermiiOptions = {}): SmsSender {
  return {
    async send(to, text) {
      const settings = await getTermii(ctx)
      if (!settings) throw new ProviderError('not_configured', 'Text messages are not set up on this server.', { provider: 'termii' })
      try {
        const result = await termiiSend(settings, to, text, opts)
        await recordProviderOutcome(ctx, 'termii', { ok: true })
        return result
      } catch (error) {
        const e = toProviderError(error, 'termii')
        // A wrong number is the number's fault, not Termii's: it does not count toward "failing"
        if (e.kind !== 'bad_destination') await recordProviderOutcome(ctx, 'termii', { ok: false, kind: e.kind, message: e.message })
        ctx.log.warn({ provider: 'termii', kind: e.kind, message: e.message }, 'termii send failed')
        throw e
      }
    },
  }
}
