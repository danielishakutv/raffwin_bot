/* ----------------------------------------------------------------------------
 * Buying Raffs inside the app (spec section 2 and 8.2): the arithmetic and the
 * order states, shared so the "You get N Raffs" line on the top-up screen can
 * never disagree with what the server credits. Integers only, always rounded
 * down. No zod here (the request schemas are in topup.ts).
 * -------------------------------------------------------------------------- */

/** The most a package may add on top, in percent */
export const TOPUP_MAX_BONUS_PERCENT = 15

/**
 * Our payment references on the shared Paystack account. Every new order is
 * RAFF- and 32 upper-case hex characters, so Raffle Win's payments stand out
 * in the Paystack dashboard next to those of another business on the account.
 */
export const TOPUP_REFERENCE_RE = /^RAFF-[0-9A-F]{32}$/
/**
 * The first form, rw_ and 32 lower-case hex characters. Never made again, but
 * an order started in this form is still ours: it settles, refunds and
 * disputes are noted, and the admin finds it, exactly like a RAFF- one.
 */
export const LEGACY_TOPUP_REFERENCE_RE = /^rw_[0-9a-f]{32}$/

/** True for a reference of ours, in either form, exactly as it is stored; anything else is another business's */
export function isTopupReference(value: unknown): value is string {
  return typeof value === 'string' && (TOPUP_REFERENCE_RE.test(value) || LEGACY_TOPUP_REFERENCE_RE.test(value))
}

/**
 * A reference typed or pasted in any case (e.g. into the admin's search box),
 * as it is stored: RAFF- with upper-case hex, or rw_ with lower-case hex. Null
 * when it is not one of ours in either form.
 */
export function topupReferenceFrom(value: string): string | null {
  const t = value.trim()
  const current = /^raff-([0-9a-f]{32})$/i.exec(t)
  if (current) return `RAFF-${current[1]!.toUpperCase()}`
  const legacy = /^rw_([0-9a-f]{32})$/i.exec(t)
  if (legacy) return `rw_${legacy[1]!.toLowerCase()}`
  return null
}

/** How the player chose to pay. 'other' lets Paystack offer everything the account has switched on. */
export const TOPUP_METHODS = ['transfer', 'card', 'other'] as const
export type TopupMethod = (typeof TOPUP_METHODS)[number]

/** The Paystack `channels` for a method; undefined = leave the field out */
export function paystackChannelsFor(method: TopupMethod): string[] | undefined {
  if (method === 'transfer') return ['bank_transfer']
  if (method === 'card') return ['card']
  return undefined
}

/**
 * pending            waiting for the payment
 * paid               settled: the Raffs are in the balance
 * flagged            money arrived but was not credited; an admin is looking at it
 * resolved_credited  an admin credited a flagged order
 * resolved_refunded  an admin recorded a refund made outside
 * failed             the payment page could not be started
 * abandoned          24 hours without a payment
 */
export const TOPUP_ORDER_STATUSES = ['pending', 'paid', 'flagged', 'resolved_credited', 'resolved_refunded', 'failed', 'abandoned'] as const
export type TopupOrderStatus = (typeof TOPUP_ORDER_STATUSES)[number]

/** Why money that arrived was not credited by itself */
export const PAYMENT_FLAG_REASONS = ['late_payment', 'amount_mismatch', 'test_payment', 'account_suspended', 'details_mismatch', 'refunded_or_disputed'] as const
export type PaymentFlagReason = (typeof PAYMENT_FLAG_REASONS)[number]

export const PAYMENT_FLAG_LABELS: Record<PaymentFlagReason, string> = {
  late_payment: 'Paid after the time allowed for this order',
  amount_mismatch: 'The amount or currency paid is not what the order asked for',
  test_payment: 'A test payment on the live site',
  account_suspended: 'The account was not active when the payment arrived',
  details_mismatch: 'The payment names a different order or player',
  refunded_or_disputed: 'Paystack reported a refund or a dispute on this payment',
}

/** What the "payment done" screen shows for an order status */
export type TopupOutcome = 'confirming' | 'credited' | 'review' | 'not_received' | 'refunded'
export function topupOutcome(status: TopupOrderStatus): TopupOutcome {
  if (status === 'paid' || status === 'resolved_credited') return 'credited'
  if (status === 'pending') return 'confirming'
  if (status === 'flagged') return 'review'
  if (status === 'resolved_refunded') return 'refunded'
  return 'not_received'
}

export interface TopupPackage {
  naira: number
  /** Extra Raffs on top, 0 to 15 */
  bonusPercent: number
  label: string | null
}

/** Raffs a whole-naira amount buys at this hour's price (kobo per Raff): floor(naira * 100 / price). 0 on bad input. */
export function topupBaseRaffs(naira: number, nairaPerRaffKobo: number): number {
  if (!Number.isSafeInteger(naira) || !Number.isSafeInteger(nairaPerRaffKobo) || naira <= 0 || nairaPerRaffKobo <= 0) return 0
  return Math.floor((naira * 100) / nairaPerRaffKobo)
}

/** floor(base * percent / 100), the percent held between 0 and 15 */
export function topupBonusRaffs(baseRaffs: number, bonusPercent: number): number {
  if (!Number.isSafeInteger(baseRaffs) || baseRaffs <= 0 || !Number.isFinite(bonusPercent)) return 0
  const pct = Math.min(TOPUP_MAX_BONUS_PERCENT, Math.max(0, Math.trunc(bonusPercent)))
  return Math.floor((baseRaffs * pct) / 100)
}

/**
 * The package an amount matches: only an amount EQUAL to a package earns its
 * bonus; with two packages of the same naira the larger percent applies.
 */
export function packageFor(naira: number, packages: readonly TopupPackage[]): TopupPackage | null {
  let best: TopupPackage | null = null
  for (const p of packages) {
    if (p.naira !== naira) continue
    if (!best || p.bonusPercent > best.bonusPercent) best = p
  }
  return best
}

export interface TopupTerms {
  nairaPerRaffKobo: number
  packages: readonly TopupPackage[]
  minNaira: number
  maxNaira: number
}

export type TopupQuote =
  | { ok: true; naira: number; baseRaffs: number; bonusRaffs: number; bonusPercent: number; raffs: number; packageLabel: string | null }
  | { ok: false; reason: 'not_whole' | 'below_min' | 'above_max' | 'too_small'; message: string }

const naira = (n: number) => `₦${n.toLocaleString('en-NG')}`

/**
 * What an amount buys under these terms, or why it cannot be bought. The
 * server runs exactly this before creating an order; the screen runs it on
 * every keystroke.
 */
export function topupQuote(amountNaira: number, terms: TopupTerms): TopupQuote {
  if (!Number.isSafeInteger(amountNaira) || amountNaira <= 0) return { ok: false, reason: 'not_whole', message: 'Enter a whole amount in naira' }
  if (amountNaira < terms.minNaira) return { ok: false, reason: 'below_min', message: `The smallest amount is ${naira(terms.minNaira)}` }
  if (amountNaira > terms.maxNaira) return { ok: false, reason: 'above_max', message: `The largest amount is ${naira(terms.maxNaira)}` }
  const baseRaffs = topupBaseRaffs(amountNaira, terms.nairaPerRaffKobo)
  if (baseRaffs < 1) return { ok: false, reason: 'too_small', message: 'That amount is too small to buy a Raff at the current price' }
  const pkg = packageFor(amountNaira, terms.packages)
  const bonusPercent = pkg ? Math.min(TOPUP_MAX_BONUS_PERCENT, Math.max(0, Math.trunc(pkg.bonusPercent))) : 0
  const bonusRaffs = topupBonusRaffs(baseRaffs, bonusPercent)
  return { ok: true, naira: amountNaira, baseRaffs, bonusRaffs, bonusPercent, raffs: baseRaffs + bonusRaffs, packageLabel: pkg?.label ?? null }
}
