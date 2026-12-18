/**
 * Settings > Integrations (spec 3.2, 8.2.3, 8.3.4, 8.3.5): the admin side of
 * services/integrations.ts. Listing and saving live there (encryption, hints,
 * the Paystack key-mode rule, the address rules, audit and security event);
 * this file adds "Send test" for each provider.
 *
 *   termii     a test text message to `to` (a Nigerian mobile number)
 *   zeptomail  a test email to `to`
 *   paystack   reads the balance: GET {PAYSTACK_API_URL}/balance with the secret key
 *
 * The test message goes through the same channel the outbox uses and is
 * recorded in outbound_messages (purpose 'test'); the result is stored on the
 * integration (last test) and returned as { ok, message }. Never a secret.
 */
import { normalizeEmail, normalizeNigerianPhone } from '@raffwin/shared'
import type { IntegrationKey, IntegrationTestBody, IntegrationTestResult } from '@raffwin/shared/messaging'
import type { AppContext } from '../context'
import { ProviderError, toProviderError } from '../lib/channels'
import { HttpError } from '../lib/http-error'
import { getPaystack, listIntegrations, recordIntegrationTest } from '../services/integrations'
import { sendDirect } from '../services/messaging/outbound'
import { plainEmail } from '../services/messaging/render'
import { kindForStatus, providerFetch, providerMessage } from '../services/messaging/provider-http'

const TEST_SMS = 'Raffle Win: this is a test message from Settings > Integrations. Text messages are working.'
const TEST_EMAIL_SUBJECT = 'Raffle Win: test email'
const TEST_EMAIL_BODY = 'This is a test email from Settings > Integrations in the Raffle Win admin.\n\nEmail is working.'

/**
 * Paystack's balance, the one read the test button makes. Done here with one
 * fetch because the payments package's Paystack client is not part of this
 * package; same rules: 15 s, no redirects, errors without the key or address.
 */
async function paystackBalance(ctx: AppContext): Promise<string> {
  const settings = await getPaystack(ctx)
  if (!settings) throw new ProviderError('not_configured', 'Paystack is not set up.', { provider: 'paystack' })
  const url = `${ctx.config.PAYSTACK_API_URL.replace(/\/+$/, '')}/balance`
  const res = await providerFetch('paystack', url, { method: 'GET', headers: { authorization: `Bearer ${settings.secretKey}` } })
  const body = (res.body ?? {}) as { status?: unknown; message?: unknown; data?: { currency?: unknown; balance?: unknown }[] }
  if (res.status < 200 || res.status >= 300 || body.status !== true) {
    const kind = kindForStatus(res.status) ?? 'rejected'
    const said = providerMessage(body.message, `Paystack answered ${res.status}.`)
    throw new ProviderError(kind, kind === 'rejected' ? `Paystack refused the secret key: ${said}` : `Paystack had a problem: ${said}`, { provider: 'paystack', status: res.status })
  }
  const ngn = body.data?.find((d) => d.currency === 'NGN') ?? body.data?.[0]
  const kobo = Number(ngn?.balance)
  const amount = Number.isFinite(kobo) ? `${typeof ngn?.currency === 'string' ? ngn.currency : 'NGN'} ${(kobo / 100).toLocaleString('en-NG', { minimumFractionDigits: 2 })}` : 'not shown'
  return `Paystack answered (${settings.mode} key). Balance: ${amount}.`
}

/** POST /admin/v1/integrations/:key/test */
export async function testIntegration(ctx: AppContext, adminId: string, key: IntegrationKey, body: IntegrationTestBody): Promise<IntegrationTestResult> {
  // The same reading the senders use: a provider that is switched off or incomplete is not tested
  const view = (await listIntegrations(ctx)).items.find((i) => i.key === key)
  if (!view) throw new HttpError('NOT_FOUND', 'No such integration.')
  let result: IntegrationTestResult
  if (!view.usable) {
    result = { ok: false, message: `Not ready to test: ${view.problem ?? 'it is not set up.'}` }
  } else if (key === 'paystack') {
    try {
      result = { ok: true, message: await paystackBalance(ctx) }
    } catch (error) {
      result = { ok: false, message: toProviderError(error, 'paystack').message }
    }
  } else if (key === 'termii') {
    const to = body.to ? normalizeNigerianPhone(body.to) : null
    if (!to) throw new HttpError('INVALID_INPUT', 'Type the Nigerian mobile number to send the test to.', { to: 'A Nigerian mobile number' })
    const r = await sendDirect(ctx, { channel: 'sms', purpose: 'test', destination: to, body: TEST_SMS, adminId, refType: 'integration', refId: key })
    result = r.ok ? { ok: true, message: `Test text sent to ${to} (${r.units ?? 1} unit${r.units === 1 ? '' : 's'}).` } : { ok: false, message: r.error.message }
  } else {
    const to = body.to ? normalizeEmail(body.to) : null
    if (!to) throw new HttpError('INVALID_INPUT', 'Type the email address to send the test to.', { to: 'An email address' })
    const mail = plainEmail(TEST_EMAIL_SUBJECT, TEST_EMAIL_BODY, { appUrl: ctx.config.PUBLIC_APP_URL })
    const r = await sendDirect(ctx, {
      channel: 'email',
      purpose: 'test',
      destination: to,
      subject: mail.subject,
      body: mail.text,
      email: mail,
      adminId,
      refType: 'integration',
      refId: key,
    })
    result = r.ok ? { ok: true, message: `Test email sent to ${to}.` } : { ok: false, message: r.error.message }
  }
  await recordIntegrationTest(ctx, key, result.ok, result.message)
  return result
}
