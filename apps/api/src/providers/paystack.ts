/**
 * Paystack (spec 2 and 8.2): the three calls the API makes, and the webhook
 * signature.
 *
 *   POST /transaction/initialize   start a payment page for one order
 *   GET  /transaction/verify/:ref  what Paystack says happened (the only answer
 *                                  that can lead to a credit)
 *   GET  /balance                  the admin's "Send test" button
 *
 *   x-paystack-signature = hex(HMAC_SHA512(key = secret key, raw request body))
 *
 * A signature only says Paystack sent an event; nothing is credited without a
 * fresh verify (services/topup/settle.ts).
 *
 * Every call: the secret key as a bearer token, JSON, a 15 s timeout, no
 * redirects followed. Every failure is a ProviderError (lib/channels.ts) whose
 * message names the call and Paystack's HTTP status only: never the key, the
 * URL or a header, so it can be logged and stored as it is.
 *
 * The address is fixed to Paystack's. Tests point it at a local stub through
 * paystackTestHooks, which only works inside vitest: no setting or
 * environment variable can send payment verification somewhere else.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { ProviderError } from '../lib/channels'

export const PAYSTACK_BASE_URL = 'https://api.paystack.co'
export const PAYSTACK_TIMEOUT_MS = 15_000

/* Test hook --------------------------------------------------------------------------- */

const overrides: { baseUrl: string | null; timeoutMs: number | null } = { baseUrl: null, timeoutMs: null }

function insideVitest(): boolean {
  return process.env.VITEST === 'true'
}

/**
 * For tests only: send calls to a local stub, or shorten the timeout. Refused
 * outside vitest, so a running server can never be redirected.
 */
export const paystackTestHooks = {
  setBaseUrl(url: string | null): void {
    if (!insideVitest()) throw new Error('paystackTestHooks are for tests only')
    overrides.baseUrl = url
  },
  setTimeoutMs(ms: number | null): void {
    if (!insideVitest()) throw new Error('paystackTestHooks are for tests only')
    overrides.timeoutMs = ms
  },
}

function baseUrl(): string {
  return (insideVitest() && overrides.baseUrl) || PAYSTACK_BASE_URL
}

function timeoutMs(): number {
  return (insideVitest() && overrides.timeoutMs) || PAYSTACK_TIMEOUT_MS
}

/* Signature --------------------------------------------------------------------------- */

export function paystackSignature(rawBody: Buffer | string, secretKey: string): string {
  return createHmac('sha512', secretKey).update(rawBody).digest('hex')
}

/** Timing-safe; false for a missing or malformed header */
export function verifyPaystackSignature(rawBody: Buffer, signature: string | undefined, secretKey: string): boolean {
  if (!signature || !/^[0-9a-f]{128}$/i.test(signature)) return false
  const expected = Buffer.from(paystackSignature(rawBody, secretKey), 'hex')
  const given = Buffer.from(signature.toLowerCase(), 'hex')
  return expected.length === given.length && timingSafeEqual(expected, given)
}

/* Results ----------------------------------------------------------------------------- */

export interface InitializeInput {
  email: string
  amountKobo: number
  reference: string
  callbackUrl: string
  /** Omitted when undefined: Paystack then offers every method the account has on */
  channels?: string[]
  metadata: Record<string, unknown>
}

export interface Initialized {
  authorizationUrl: string
  accessCode: string | null
  reference: string
}

/** What a verify answer says, in our names and types */
export interface VerifiedTransaction {
  id: number | null
  /** success, failed, abandoned, ongoing, pending, reversed ... */
  status: string
  reference: string
  amountKobo: number
  currency: string
  paidAt: Date | null
  channel: string | null
  /** 'live' or 'test' */
  domain: string | null
  /** Paystack's fee in kobo, when it says */
  feesKobo: number | null
  metadata: Record<string, unknown>
}

export interface PaystackBalance {
  currency: string
  balanceKobo: number
}

const initializeData = z.object({
  authorization_url: z.string().url(),
  access_code: z.string().nullable().optional(),
  reference: z.string(),
})

const transactionData = z.object({
  id: z.number().nullable().optional(),
  status: z.string(),
  reference: z.string(),
  amount: z.number().int(),
  currency: z.string(),
  paid_at: z.string().nullable().optional(),
  paidAt: z.string().nullable().optional(),
  channel: z.string().nullable().optional(),
  domain: z.string().nullable().optional(),
  fees: z.number().nullable().optional(),
  // An object, a JSON string when it was sent as one, or "" / null when there is none
  metadata: z.unknown().optional(),
})

const balanceData = z.array(z.object({ currency: z.string(), balance: z.number() }))

function metadataOf(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>
  if (typeof raw !== 'string' || !raw.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    // Not JSON: Paystack gave the metadata back as some other text, so it names nothing of ours
    if (error instanceof SyntaxError) return {}
    throw error
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
}

function dateOf(raw: string | null | undefined): Date | null {
  if (!raw) return null
  const t = Date.parse(raw)
  return Number.isFinite(t) ? new Date(t) : null
}

/* Client ------------------------------------------------------------------------------ */

type Call = 'initialize' | 'verify' | 'balance'

function failed(call: Call, status: number): ProviderError {
  if (status === 429) return new ProviderError('rate_limited', `Paystack asked us to slow down (${call}, 429)`, { provider: 'paystack', status })
  if (status >= 500) return new ProviderError('unreachable', `Paystack answered ${status} to ${call}`, { provider: 'paystack', status })
  return new ProviderError('rejected', `Paystack refused ${call} (${status})`, { provider: 'paystack', status })
}

export class PaystackClient {
  constructor(private readonly secretKey: string) {}

  private async call(call: Call, method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    let res: Response
    try {
      res = await fetch(`${baseUrl()}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.secretKey}`, 'content-type': 'application/json', accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        // A redirect is not Paystack answering: refuse it rather than send the key on
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs()),
      })
    } catch (error) {
      const name = error instanceof Error ? error.name : 'error'
      throw new ProviderError('unreachable', `Paystack did not answer ${call} (${name === 'TimeoutError' ? 'timed out' : name})`, { provider: 'paystack' })
    }
    let json: { status?: unknown; data?: unknown } | null = null
    try {
      json = (await res.json()) as { status?: unknown; data?: unknown } | null
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      // Not JSON: judged by the HTTP status below
      json = null
    }
    if (!res.ok) throw failed(call, res.status)
    if (!json || json.status !== true) throw new ProviderError('rejected', `Paystack said no to ${call}`, { provider: 'paystack', status: res.status })
    return json.data
  }

  async initialize(input: InitializeInput): Promise<Initialized> {
    const data = await this.call('initialize', 'POST', '/transaction/initialize', {
      email: input.email,
      amount: input.amountKobo,
      currency: 'NGN',
      reference: input.reference,
      callback_url: input.callbackUrl,
      ...(input.channels ? { channels: input.channels } : {}),
      metadata: input.metadata,
    })
    const parsed = initializeData.safeParse(data)
    if (!parsed.success) throw new ProviderError('rejected', 'Paystack gave an initialize answer we cannot read', { provider: 'paystack' })
    return { authorizationUrl: parsed.data.authorization_url, accessCode: parsed.data.access_code ?? null, reference: parsed.data.reference }
  }

  async verify(reference: string): Promise<VerifiedTransaction> {
    const data = await this.call('verify', 'GET', `/transaction/verify/${encodeURIComponent(reference)}`)
    const parsed = transactionData.safeParse(data)
    if (!parsed.success) throw new ProviderError('rejected', 'Paystack gave a verify answer we cannot read', { provider: 'paystack' })
    const t = parsed.data
    return {
      id: t.id ?? null,
      status: t.status,
      reference: t.reference,
      amountKobo: t.amount,
      currency: t.currency,
      paidAt: dateOf(t.paid_at ?? t.paidAt),
      channel: t.channel ?? null,
      domain: t.domain ?? null,
      feesKobo: typeof t.fees === 'number' && Number.isSafeInteger(t.fees) && t.fees >= 0 ? t.fees : null,
      metadata: metadataOf(t.metadata),
    }
  }

  async balance(): Promise<PaystackBalance[]> {
    const data = await this.call('balance', 'GET', '/balance')
    const parsed = balanceData.safeParse(data)
    if (!parsed.success) throw new ProviderError('rejected', 'Paystack gave a balance answer we cannot read', { provider: 'paystack' })
    return parsed.data.map((b) => ({ currency: b.currency, balanceKobo: b.balance }))
  }
}
