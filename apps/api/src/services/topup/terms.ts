/**
 * Whether players can buy Raffs inside the app right now, and on what terms
 * (spec 2 and 8.2.3, 8.2.5, 8.2.9).
 *
 * Top-up is available only when all of these hold:
 *   - Paystack is set up in Settings > Integrations with a key this
 *     environment accepts (getPaystack returns null otherwise: production takes
 *     sk_live_ keys only, staging sk_test_ only);
 *   - PUBLIC_APP_URL is set (the callback address and the placeholder email
 *     domain come from it);
 *   - the feature switch `topup` is on, once the registry has one.
 */
import { FEATURES, type FeatureKey } from '@raffwin/shared'
import { TOPUP_METHODS, type TopupOptions } from '@raffwin/shared/topup'
import type { AppContext } from '../../context'
import type { UserRow } from '../../db/schema'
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

/**
 * The feature switch for top-up. The registry (@raffwin/shared features.ts)
 * has no `topup` entry yet; until it does, top-up depends on Paystack alone.
 */
async function topupSwitchOn(ctx: AppContext, userId: string | null): Promise<boolean> {
  const key = 'topup'
  if (!(key in FEATURES)) return true
  return isFeatureOn(ctx.db, key as FeatureKey, userId)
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
  if (!(await topupSwitchOn(ctx, userId))) return { enabled: false, paystack, reason: 'the topup switch is off' }
  return { enabled: true, paystack, reason: null }
}

/** GET /v1/topup/options */
export async function topupOptions(ctx: AppContext, user: UserRow): Promise<TopupOptions> {
  const [available, quote, sales] = await Promise.all([topupAvailability(ctx, user.id), currentQuote(ctx.db, ctx.now()), salesSettings(ctx.db)])
  return {
    enabled: available.enabled,
    rate: { id: quote.id, nairaPerRaffKobo: quote.nairaPerRaffKobo, validUntil: quote.expiresAt.toISOString() },
    packages: sales.packages,
    minNaira: sales.minNaira,
    maxNaira: sales.maxNaira,
    methods: [...TOPUP_METHODS],
  }
}

/**
 * The email Paystack is given (8.2.9): the player's verified email, else a
 * placeholder on pay.<app host> that names the account and reaches nobody.
 * Sign-up refuses that domain (8.1.15), so it can never become a real
 * player's address.
 */
export function paystackEmailFor(ctx: AppContext, user: Pick<UserRow, 'id' | 'email' | 'emailVerifiedAt'>): string {
  if (user.email && user.emailVerifiedAt) return user.email
  const host = new URL(requireAppUrl(ctx)).hostname
  return `u${user.id.replace(/-/g, '').toLowerCase()}@pay.${host}`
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
