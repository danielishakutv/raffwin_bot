/**
 * Raffs bought on the sales site (decision of 19 Oct). The sales site's
 * backend tells us about a confirmed payment through the signed relay
 * (http/relay.ts); this is where it becomes Raffs.
 *
 *   account   who this Telegram id is here, their balance, the rate this hour
 *             and the sales options an admin set (Settings > Rate and sales)
 *   credit    one confirmed payment, credited once
 *
 * A credit is never taken on trust, even signed. It must name a real hourly
 * quote and carry exactly that quote's price; its Raffs must be what the naira
 * buys at that price (rounded down) plus a bonus of at most 15%; the quote
 * must be recent for the payment; the naira must be within the admin's
 * maximum. So a leaked relay secret still cannot mint Raffs at a made-up rate.
 *
 * Idempotent on the payment reference (purchases_reference_key): the same
 * payment again answers "already credited" with the same figures; the same
 * reference with different figures is refused as a conflict.
 *
 * recordPurchase is the one way a purchases row is written: the relay credit
 * here and the in-app top-up (services/topup/settle.ts, and an admin's
 * resolve in admin/payments.ts) both go through it, so a purchase always has
 * exactly one ledger row, one purchases row, the player's notice and the
 * referrer's.
 */
import { randomUUID } from 'node:crypto'
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import {
  bonusRaffs,
  MAX_BONUS_PERCENT,
  raffsForNaira,
  type AccountResponse,
  type RateResponse,
  type CreditRequest,
  type CreditResponse,
  type FlagKind,
  type FlagRequest,
  type RelayRefusal,
} from '@raffwin/relay'
import type { AppContext } from '../context'
import { uniqueViolation } from '../db/client'
import { adminRoles, adminUsers, purchases, rateQuotes, securityEvents, users, type PurchaseRow, type UserRow } from '../db/schema'
import { recordSecurityEvent } from '../lib/security-events'
import { escapeHtml } from '../lib/html'
import { post, type Tx } from './ledger'
import { enqueue, openAppButton } from './notify'
import { currentQuote } from './rates'
import { getSetting, salesSettings } from './settings'
import { tellReferrerTopUp } from './referral-notices'

/** How long after its hour a quote can still be what a payment is credited at (30 min to pay + 2 h to confirm + the hour itself, with room) */
export const QUOTE_MAX_AGE_MS = 4 * 3_600_000
/** A payment time this far ahead of our clock is refused */
const PAID_AHEAD_MS = 5 * 60_000

/** This hour's rate and the admin's sales options (relay 'rate', and part of 'account'). */
export async function rateAndSales(ctx: AppContext): Promise<RateResponse> {
  const quote = await currentQuote(ctx.db, ctx.now())
  const base = quote.baseNairaPerRaffKobo ?? (await getSetting(ctx.db, 'rate.base_naira_per_raff_kobo'))
  const rate = { id: quote.id, nairaPerRaffKobo: quote.nairaPerRaffKobo, baseNairaPerRaffKobo: base, validUntil: quote.expiresAt.toISOString() }
  return { rate, sales: await salesSettings(ctx.db) }
}

export async function accountFor(ctx: AppContext, telegramId: number): Promise<AccountResponse> {
  const { rate, sales } = await rateAndSales(ctx)
  const [user] = await ctx.db.select({ status: users.status, balance: users.balanceCache }).from(users).where(eq(users.telegramId, telegramId))
  if (!user) return { exists: false, rate, sales }
  return { exists: true, status: user.status === 'active' ? 'active' : 'suspended', balance: user.balance, rate, sales }
}

const FLAG_TEXT: Record<FlagKind, string> = {
  late_payment: 'Paid after the quote ran out, so it was not credited',
  amount_mismatch: 'Paystack and the quote disagree on the amount',
  credit_refused: 'This API refused the credit',
  credit_stuck: 'The credit has not been delivered for a day',
  unmatched: 'A Paystack payment with no matching quote',
  refund: 'Refunded in Paystack',
  dispute: 'Disputed (chargeback) in Paystack',
}

/**
 * The sales site found a payment it will not settle itself. Recorded once per
 * reference and kind (Security tab, kind sales_<kind>), and the super and
 * finance admins get a bot message. Settled by hand: a refund in Paystack,
 * or a balance adjustment here.
 */
export async function flagPayment(ctx: AppContext, f: FlagRequest): Promise<{ recorded: boolean }> {
  const kind = `sales_${f.kind}`
  const [seen] = await ctx.db
    .select({ id: securityEvents.id })
    .from(securityEvents)
    .where(and(eq(securityEvents.kind, kind), sql`${securityEvents.details}->>'reference' = ${f.reference}`))
    .limit(1)
  if (seen) return { recorded: false }
  await recordSecurityEvent(ctx.db, ctx.log, {
    severity: 'high',
    category: 'relay',
    kind,
    ipHash: null,
    route: 'relay flag',
    details: { reference: f.reference, telegramId: f.telegramId, nairaKobo: f.nairaKobo, detail: f.detail },
    actionTaken: 'none',
  })

  if (ctx.sendTelegram) {
    const naira = f.nairaKobo !== null ? ` ₦${(f.nairaKobo / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })}` : ''
    const text = [
      `Sales site: a payment needs attention`,
      '',
      `${FLAG_TEXT[f.kind]}.${naira}`,
      `Reference ${f.reference}${f.telegramId ? `, Telegram id ${f.telegramId}` : ''}.`,
      f.detail,
      '',
      'Check it in Paystack, then refund it there or credit the player with an admin credit.',
    ].join('\n')
    // Roles are editable now: whoever's live role holds alerts.receive is told, as for every other admin alert
    const admins = await ctx.db
      .select({ telegramId: adminUsers.telegramId })
      .from(adminUsers)
      .innerJoin(adminRoles, eq(adminRoles.key, adminUsers.role))
      .where(
        and(eq(adminUsers.status, 'active'), isNull(adminRoles.archivedAt), sql`${adminRoles.permissions} ? 'alerts.receive'`, isNotNull(adminUsers.telegramId)),
      )
    for (const a of admins) {
      try {
        await ctx.sendTelegram(a.telegramId as number, text)
      } catch (error) {
        ctx.log.warn({ err: error, reference: f.reference }, 'could not tell an admin about a flagged payment')
      }
    }
  }
  return { recorded: true }
}

/** One purchase as recordPurchase writes it. The figures are the ones fixed when the price was given, never recomputed here. */
export interface PurchaseInput {
  /** The payment reference: unique, so the same payment can never be written twice */
  reference: string
  origin: 'sales_site' | 'in_app'
  /** The sales site's quote id, or the payment_orders id */
  quoteId: string
  nairaKobo: number
  rateId: string
  nairaPerRaffKobo: number
  baseRaffs: number
  bonusRaffs: number
  /** Paystack's time of payment */
  paidAt: Date
}

export interface RecordedPurchase {
  /** The purchases row id (also the ledger row's referenceId) */
  id: string
  ledgerId: string
  raffs: number
  /** The player's balance after the credit */
  balance: number
}

/**
 * Credits one purchase inside the caller's transaction: ONE ledger row of
 * type 'purchase' for base plus bonus (the bonus lives only in
 * purchases.bonus_raffs), the purchases row, the player's notice and the
 * referrer's (a purchase pays no commission). The caller has locked `user`
 * FOR UPDATE and checked the reference is new; a race on the reference still
 * ends in purchases_reference_key, which rolls the whole transaction back.
 */
export async function recordPurchase(ctx: AppContext, tx: Tx, user: UserRow, p: PurchaseInput): Promise<RecordedPurchase> {
  const id = randomUUID()
  const raffs = p.baseRaffs + p.bonusRaffs
  const naira = (p.nairaKobo / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })
  const entry = await post(tx, {
    userId: user.id,
    type: 'purchase',
    raffs,
    note: p.bonusRaffs ? `Bought for ₦${naira} (${p.bonusRaffs} bonus)` : `Bought for ₦${naira}`,
    referenceType: 'purchase',
    referenceId: id,
  })
  await tx.insert(purchases).values({
    id,
    reference: p.reference,
    source: 'paystack',
    origin: p.origin,
    userId: user.id,
    telegramId: user.telegramId,
    quoteId: p.quoteId,
    nairaKobo: p.nairaKobo,
    rateId: p.rateId,
    nairaPerRaffKobo: p.nairaPerRaffKobo,
    baseRaffs: p.baseRaffs,
    bonusRaffs: p.bonusRaffs,
    raffs,
    paidAt: p.paidAt,
    ledgerId: entry.id,
  })

  // The player is told on every channel they have; no link anywhere but to their own wallet
  const button = openAppButton(ctx, 'Open my wallet', 'wallet')
  const n = (x: number) => x.toLocaleString('en-NG')
  await enqueue(tx, {
    userId: user.id,
    kind: 'purchase',
    title: `${n(raffs)} Raffs are in your balance`,
    text: [
      `<b>${n(raffs)} Raffs are in your balance</b>`,
      '',
      `Your payment of ₦${escapeHtml(naira)} went through${p.bonusRaffs ? `, with ${n(p.bonusRaffs)} bonus Raffs` : ''}. Your balance is now ${n(entry.balanceAfter)} Raffs.`,
    ].join('\n'),
    buttons: button ? [[button]] : null,
    link: '/wallet',
    dedupeKey: `purchase:${id}`,
  })
  await tellReferrerTopUp(ctx, tx, user, raffs, `purchase:${id}`)
  return { id, ledgerId: entry.id, raffs, balance: entry.balanceAfter }
}

export type CreditOutcome = { ok: true; response: CreditResponse } | { ok: false; refusal: RelayRefusal; message: string }

const refuse = (refusal: RelayRefusal, message: string): CreditOutcome => ({ ok: false, refusal, message })

/** The checks that do not need the player: is this amount right for this quote? */
async function checkAmounts(ctx: AppContext, c: CreditRequest): Promise<CreditOutcome | null> {
  const [quote] = await ctx.db.select().from(rateQuotes).where(eq(rateQuotes.id, c.rateId))
  if (!quote) return refuse('out_of_bounds', 'No such rate')
  if (quote.nairaPerRaffKobo !== c.nairaPerRaffKobo) return refuse('out_of_bounds', `Rate ${c.nairaPerRaffKobo} is not the quote's ${quote.nairaPerRaffKobo}`)
  const paidAt = Date.parse(c.paidAt)
  if (paidAt < quote.hourStart.getTime() || paidAt - quote.hourStart.getTime() > QUOTE_MAX_AGE_MS) return refuse('out_of_bounds', 'Payment time is outside the quote window')
  if (paidAt > ctx.now() + PAID_AHEAD_MS) return refuse('out_of_bounds', 'Payment time is in the future')
  if (c.baseRaffs !== raffsForNaira(c.nairaKobo, c.nairaPerRaffKobo)) return refuse('out_of_bounds', 'Raffs do not match the naira at that rate')
  if (c.bonusRaffs > bonusRaffs(c.baseRaffs, MAX_BONUS_PERCENT)) return refuse('out_of_bounds', 'Bonus above the maximum')
  const maxNaira = await getSetting(ctx.db, 'sales.max_naira')
  if (c.nairaKobo > maxNaira * 100) return refuse('out_of_bounds', `Above the ₦${maxNaira} maximum`)
  return null
}

function sameCredit(row: PurchaseRow, c: CreditRequest): boolean {
  return (
    row.telegramId === c.telegramId &&
    row.quoteId === c.quoteId &&
    row.nairaKobo === c.nairaKobo &&
    row.rateId === c.rateId &&
    row.baseRaffs === c.baseRaffs &&
    row.bonusRaffs === c.bonusRaffs
  )
}

/** The answer for a reference already credited */
async function repeat(ctx: AppContext, c: CreditRequest): Promise<CreditOutcome | null> {
  const [row] = await ctx.db.select().from(purchases).where(eq(purchases.reference, c.reference))
  if (!row) return null
  if (!sameCredit(row, c)) return refuse('reference_conflict', 'This reference was credited with different figures')
  const [u] = await ctx.db.select({ balance: users.balanceCache }).from(users).where(eq(users.id, row.userId))
  return { ok: true, response: { status: 'already_credited', creditId: row.id, raffs: row.raffs, balance: u?.balance ?? 0 } }
}

export async function creditPurchase(ctx: AppContext, c: CreditRequest): Promise<CreditOutcome> {
  const before = await repeat(ctx, c)
  if (before) return before
  const wrong = await checkAmounts(ctx, c)
  if (wrong) return wrong

  try {
    return await ctx.db.transaction(async (tx) => {
      // The player's row is the lock: two credits for one player queue here
      const [user] = await tx.select().from(users).where(eq(users.telegramId, c.telegramId)).for('update')
      if (!user) return refuse('no_account', 'No player with this Telegram id')
      if (user.status !== 'active') return refuse('account_suspended', `The player is ${user.status}`)
      // Under the lock: a repeat that arrived while we were checking
      const [dup] = await tx.select().from(purchases).where(eq(purchases.reference, c.reference))
      if (dup) {
        if (!sameCredit(dup, c)) return refuse('reference_conflict', 'This reference was credited with different figures')
        return { ok: true as const, response: { status: 'already_credited' as const, creditId: dup.id, raffs: dup.raffs, balance: user.balanceCache } }
      }

      const done = await recordPurchase(ctx, tx, user, {
        reference: c.reference,
        origin: 'sales_site',
        quoteId: c.quoteId,
        nairaKobo: c.nairaKobo,
        rateId: c.rateId,
        nairaPerRaffKobo: c.nairaPerRaffKobo,
        baseRaffs: c.baseRaffs,
        bonusRaffs: c.bonusRaffs,
        paidAt: new Date(c.paidAt),
      })
      return { ok: true as const, response: { status: 'credited' as const, creditId: done.id, raffs: done.raffs, balance: done.balance } }
    })
  } catch (error) {
    // Two deliveries of one payment for different players at the same instant: the unique reference stops the second
    if (uniqueViolation(error) === 'purchases_reference_key') {
      const after = await repeat(ctx, c)
      if (after) return after
    }
    throw error
  }
}
