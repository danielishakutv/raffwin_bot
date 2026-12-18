/**
 * Whether players can buy Raffs inside the app right now, and on what terms
 * (spec 2 and 8.2.3, 8.2.5, 8.2.9).
 *
 * Top-up is available only when all of these hold:
 *   - Paystack is set up in Settings > Integrations with a key this
 *     environment accepts (getPaystack returns null otherwise: production takes
 *     sk_live_ keys only, staging sk_test_ only);
 *   - PUBLIC_APP_URL is set (the callback address comes from it);
 *   - the feature switch `topup` is on (for this player, when one is named).
 *
 * And a player starts one only with a confirmed email on the account
 * (needsEmail false): Paystack is given that address and nothing else.
 */
import { TOPUP_MESSAGES, TOPUP_METHODS, type TopupOptions } from '@raffwin/shared/topup'
import type { AppContext } from '../../context'
import type { UserRow } from '../../db/schema'
import { HttpError } from '../../lib/http-error'
import { PaystackClient } from '../../providers/paystack'
import { isFeatureOn } from '../features'
import { getPaystack, type PaystackSettings } from '../integrations'
import { currentQuote } from '../rates'
import { salesSettings } from '../settings'

/** Where Paystack sends the player back after paying (8.2.9) */
export const TOPUP_DONE_PATH = '/wallet/topup/done'

export interface Paystack {
  settings: PaystackSettings
  client: PaystackClient
}

/** The Paystack client with the stored key; null when Paystack is not usable here */
export async function paystackFor(ctx: AppContext): Promise<Paystack | null> {
  const settings = await getPaystack(ctx)
  if (!settings) return null
  return { settings, client: new PaystackClient(settings.secretKey) }
}

export interface TopupAvailability {
  enabled: boolean
  paystack: Paystack | null
  /** Why it is off, for logs; never shown with a key or an address in it */
  reason: string | null
}

/** Whether a top-up can start now (for this player, when given): also what GET /v1/public/config reports as topup.enabled */
export async function topupAvailability(ctx: AppContext, userId: string | null = null): Promise<TopupAvailability> {
  if (!ctx.config.PUBLIC_APP_URL) return { enabled: false, paystack: null, reason: 'PUBLIC_APP_URL is not set' }
  const paystack = await paystackFor(ctx)
  if (!paystack) return { enabled: false, paystack: null, reason: 'Paystack is not set up' }
  if (!(await isFeatureOn(ctx.db, 'topup', userId))) return { enabled: false, paystack, reason: 'the topup switch is off' }
  return { enabled: true, paystack, reason: null }
}

/** GET /v1/topup/options */
export async function topupOptions(ctx: AppContext, user: UserRow): Promise<TopupOptions> {
  const [available, quote, sales] = await Promise.all([topupAvailability(ctx, user.id), currentQuote(ctx.db, ctx.now()), salesSettings(ctx.db)])
  return {
    enabled: available.enabled,
    needsEmail: paystackEmailFor(user) === null,
    rate: { id: quote.id, nairaPerRaffKobo: quote.nairaPerRaffKobo, validUntil: quote.expiresAt.toISOString() },
    packages: sales.packages,
    minNaira: sales.minNaira,
    maxNaira: sales.maxNaira,
    methods: [...TOPUP_METHODS],
  }
}

/**
 * The email Paystack is given (8.2.9): the player's own confirmed email, or
 * null when there is none, and then no order may start (409 EMAIL_REQUIRED).
 * An address typed but never confirmed (users.email_unverified, or a contact
 * change whose code was not typed back) is never given to Paystack.
 *
 * Until 18 Dec 2026 a player with no confirmed email got a placeholder on
 * pay.<app host>; orders made then keep it in payment_orders.paystack_email
 * and settle as before. No new order gets one.
 */
export function paystackEmailFor(user: Pick<UserRow, 'email' | 'emailVerifiedAt'>): string | null {
  return user.email && user.emailVerifiedAt ? user.email : null
}

/** POST /v1/topup for a player with no confirmed email */
export function emailRequired(): HttpError {
  return new HttpError('EMAIL_REQUIRED', TOPUP_MESSAGES.emailRequired)
}

/** <PUBLIC_APP_URL>/wallet/topup/done */
export function topupCallbackUrl(ctx: AppContext): string {
  return new URL(TOPUP_DONE_PATH, requireAppUrl(ctx)).toString()
}

function requireAppUrl(ctx: AppContext): string {
  const url = ctx.config.PUBLIC_APP_URL
  // topupAvailability refuses before any order exists without it, so this is a bug if reached
  if (!url) throw new Error('PUBLIC_APP_URL is not set; top-up should have been refused before this')
  return url
}
